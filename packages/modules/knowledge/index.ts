import { defineModule, kernelRecords, rebuild, type Actor, type Projection, type Space } from "@singularity/kernel";
import { object, record, string, strings } from "../schema";

interface Revision {
  title: string;
  body: string;
  version: number;
}
interface Page {
  history: Revision[];
  links: string[];
  readRoles: string[];
}

const content = { id: string, title: string, body: string };
const creation = object({ ...content, readRoles: strings });
const revision = object(content);
const link = object({ id: string, target: string });
const permissions = object({ id: string, readRoles: strings });

const pages: Projection<Map<string, Page>> = {
  init: () => new Map(),
  apply(state, event) {
    switch (event.type) {
      case "page.created":
      case "page.revised": {
        const { id, title, body, readRoles } = event.data as { id: string; title: string; body: string; readRoles?: string[] };
        const page = state.get(id) ?? { history: [], links: [], readRoles: readRoles! };
        return new Map(state).set(id, { ...page, history: [...page.history, { title, body, version: event.streamVersion }] });
      }
      case "page.linked": {
        const { id, target } = event.data as { id: string; target: string };
        const page = state.get(id)!;
        return new Map(state).set(id, { ...page, links: [...page.links, target] });
      }
      case "page.permissionsset": {
        const { id, readRoles } = event.data as { id: string; readRoles: string[] };
        return new Map(state).set(id, { ...state.get(id)!, readRoles });
      }
      default: return state;
    }
  },
};

export const knowledge = defineModule({
  name: "knowledge",
  projections: { pages },
  queries: { pages: { name: "page.read", permission: "page.read", schema: object({ id: string }),
    outputSchema: { anyOf: [{ type: "null" }, { type: "object", required: ["history", "links", "readRoles"] }] },
    run: (space, input, actor, principal) => readPage(space, input.id as string, actor, principal) ?? null,
  } },
  events: {
    "claim.recorded": { v: 1, schema: object({ title: string, body: string }) },
    "page.created": { v: 1, schema: creation }, "page.revised": { v: 1, schema: revision },
    "page.linked": { v: 1, schema: link }, "page.permissionsset": { v: 1, schema: permissions },
  },
  commands: {
    "claim.record": { schema: object({ title: string, body: string }), decide(_, { input, id }) {
      return record("claim.recorded", "claim:" + id, input);
    } },
    "page.create": { schema: creation, decide({ pages }, { input }) {
      if (!input.id.trim() || !input.title.trim()) return { refusal: "Expected a page id and title." };
      if (pages.has(input.id)) return { refusal: "Page already exists." };
      return record("page.created", "page:" + input.id, input);
    } },
    "page.revise": { schema: revision, decide({ pages }, { input }) {
      if (!pages.has(input.id)) return { refusal: "Unknown page." };
      if (!input.title.trim()) return { refusal: "Expected a title." };
      return record("page.revised", "page:" + input.id, input);
    } },
    "page.link": { schema: link, decide({ pages }, { input }) {
      const page = pages.get(input.id);
      if (!page || !pages.has(input.target)) return { refusal: "Unknown page." };
      if (page.links.includes(input.target)) return { refusal: "Link already exists." };
      return record("page.linked", "page:" + input.id, input);
    } },
    "page.setpermissions": { schema: permissions, decide({ pages }, { input }) {
      if (!pages.has(input.id)) return { refusal: "Unknown page." };
      return record("page.permissionsset", "page:" + input.id, input);
    } },
  },
});

// Check both the permission to read pages and the roles on the page.
export function pageVisibility(space: Space, actor: Actor, principal: string | null) {
  const records = kernelRecords(space);
  const identity = records.identity(actor.id);
  if (!identity?.active || identity.kind !== actor.kind) return;
  let roles = identity.roles;
  if (actor.kind === "person") {
    if (principal !== null && principal !== actor.id) return;
    if (!records.personPermits(actor.id, "page.read")) return;
  } else {
    if (!principal || !records.delegationPermits(actor.id, principal, "page.read")) return;
    roles = records.identity(principal)!.roles;
  }
  // Owners read every page; everyone else reads pages shared with one of their roles.
  const owner = records.isOwner(actor.kind === "person" ? actor.id : principal!);
  return (readRoles: readonly string[]) => owner || readRoles.some(role => roles.includes(role));
}

export function readPage(space: Space, id: string, actor: Actor, principal: string | null = null) {
  return space.readTransaction(() => {
    const permits = pageVisibility(space, actor, principal);
    if (!permits) return;
    const index = rebuild(space, pages);
    const visible = (page: Page | undefined) => !!page && permits(page.readRoles);
    const page = index.get(id);
    if (!page || !visible(page)) return;
    return { ...page, links: page.links.filter(target => visible(index.get(target))) };
  });
}
