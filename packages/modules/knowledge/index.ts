import { defineModule, kernelRecords, rebuild, type Actor, type Projection, type Space } from "@singularity/kernel";
import { object, record, string, strings } from "../schema";

interface Revision {
  title: string;
  body: string;
  version: number;
}
interface Page {
  parent?: string;
  template?: { id: string; version: number };
  history: Revision[];
  links: string[];
  readRoles: string[];
}

const content = { id: string, title: string, body: string };
const creation = object({ ...content, readRoles: strings });
const location = { ...object({ id: string, parent: string }), optional: ["parent"] } as const;
const createInput = { ...object({ ...creation.properties, parent: string }), optional: ["parent"] } as const;
const source = object({ id: string, template: string, version: { type: "number" } });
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
      case "page.moved": {
        const { id, parent } = event.data as { id: string; parent?: string };
        return new Map(state).set(id, { ...state.get(id)!, parent });
      }
      case "page.templated": {
        const { id, template, version } = event.data as { id: string; template: string; version: number };
        return new Map(state).set(id, { ...state.get(id)!, template: { id: template, version } });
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

// One answer for a missing page, a page the caller cannot read and a move that would nest a page
// inside itself, so placing pages reveals nothing about pages the caller cannot see.
const placementRefusal = "Cannot place the page there.";

function createPage(index: Map<string, Page>, input: { id: string; title: string; body: string; readRoles: string[]; parent?: string }) {
  if (!input.id.trim() || !input.title.trim()) return { refusal: "Expected a page id and title." };
  if (index.has(input.id)) return { refusal: "Page already exists." };
  const { parent, ...data } = input;
  const result = record("page.created", "page:" + input.id, data);
  if (parent !== undefined) {
    if (!index.has(parent)) return { refusal: placementRefusal };
    result.events.push(...record("page.moved", "page:" + input.id, { id: input.id, parent }).events);
  }
  return result;
}

export const knowledge = defineModule({
  name: "knowledge",
  projections: { pages },
  queries: { pages: { name: "page.read", permission: "page.read", schema: object({ id: string }),
    outputSchema: { anyOf: [{ type: "null" }, { type: "object", required: ["history", "links", "readRoles"] }] },
    run: (space, input, actor, principal) => readPage(space, input.id as string, actor, principal) ?? null,
  } },
  events: {
    "claim.recorded": { v: 1, schema: object({ title: string, body: string }) },
    "page.moved": { v: 1, schema: location }, "page.templated": { v: 1, schema: source },
    "page.created": { v: 1, schema: creation }, "page.revised": { v: 1, schema: revision },
    "page.linked": { v: 1, schema: link }, "page.permissionsset": { v: 1, schema: permissions },
  },
  commands: {
    "claim.record": { schema: object({ title: string, body: string }), decide(_, { input, id }) {
      return record("claim.recorded", "claim:" + id, input);
    } },
    "page.create": { schema: createInput, decide({ pages }, { input }) {
      return createPage(pages, input);
    } },
    "page.move": { schema: location, decide({ pages }, { input }) {
      const { id, parent } = input;
      if (!pages.has(id)) return { refusal: placementRefusal };
      if (parent !== undefined && !pages.has(parent)) return { refusal: placementRefusal };
      for (let ancestor = parent; ancestor !== undefined; ancestor = pages.get(ancestor)!.parent) {
        if (ancestor === id) return { refusal: placementRefusal };
      }
      if (pages.get(id)!.parent === parent) return { refusal: "Page already has that location." };
      return record("page.moved", "page:" + id, input);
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
export function pageVisibility(space: Space, actor: Actor, principal: string | null, throughSeq?: number) {
  const records = kernelRecords(space, { throughSeq });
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

export function readPage(space: Space, id: string, actor: Actor, principal: string | null = null, throughSeq?: number) {
  return space.readTransaction(() => {
    const permits = pageVisibility(space, actor, principal, throughSeq);
    if (!permits) return;
    const index = rebuild(space, pages, { throughSeq });
    const visible = (page: Page | undefined) => !!page && permits(page.readRoles);
    const page = index.get(id);
    if (!page || !visible(page)) return;
    const { parent, template, ...rest } = page;
    return { ...rest, links: page.links.filter(target => visible(index.get(target))),
      ...(parent !== undefined && visible(index.get(parent)) ? { parent } : {}),
      ...(template && visible(index.get(template.id)) ? { template } : {}) };
  });
}

// Placing a page needs read access to the page and to its new parent; the module's decision runs
// only when both are readable, so a hidden page answers exactly like a missing one.
function readable(space: Space, command: { actor: Actor; principal: string | null }, ids: readonly (string | undefined)[]) {
  const permits = pageVisibility(space, command.actor, command.principal);
  const index = rebuild(space, pages);
  return ids.every(id => id === undefined || (!!permits && !!index.get(id) && permits(index.get(id)!.readRoles)));
}
for (const name of ["page.move", "page.create"] as const) {
  const route = knowledge.routes.get(name)!;
  knowledge.routes.set(name, { ...route, run(space, command, approved) {
    const input = command.input as { id: string; parent?: string };
    const ids = name === "page.move" ? [input.id, input.parent] : [input.parent];
    if (!readable(space, command, ids)) return { refusal: placementRefusal };
    return route.run(space, command, approved);
  } });
}

// Intake holds the write lock while the route checks access and copies the revision.
const copyInput = { ...object({ id: string, template: string, readRoles: strings, parent: string }), optional: ["parent"] } as const;
knowledge.routes.set("page.fromtemplate", {
  schema: copyInput,
  run(space, command) {
    const { template, ...destination } = command.input as { id: string; template: string; readRoles: string[]; parent?: string };
    const index = rebuild(space, pages);
    const page = index.get(template);
    if (!page || !pageVisibility(space, command.actor, command.principal)?.(page.readRoles)) return { refusal: "Template unavailable." };
    if (!readable(space, command, [destination.parent])) return { refusal: placementRefusal };
    const { title, body, version } = page.history.at(-1)!;
    const created = createPage(index, { ...destination, title, body });
    if ("refusal" in created) return created;
    const provenance = record("page.templated", "page:" + destination.id, { id: destination.id, template, version });
    return { events: [...created.events, ...provenance.events] };
  },
});

function visiblePages(space: Space, actor: Actor, principal: string | null) {
  const permits = pageVisibility(space, actor, principal);
  return new Map(permits ? [...rebuild(space, pages)].filter(([, page]) => permits(page.readRoles)) : []);
}

const summaries = { type: "array", items: { type: "object", required: ["id", "title"] } };
knowledge.queries.set("page.browse", {
  permission: "page.read", schema: { ...object({ parent: string }), optional: ["parent"] }, outputSchema: summaries,
  run(space, input, actor, principal) {
    return space.readTransaction(() => {
      const visible = visiblePages(space, actor, principal);
      return [...visible].filter(([, page]) => {
        const parent = page.parent !== undefined && visible.has(page.parent) ? page.parent : undefined;
        return input.parent === parent;
      }).map(([id, page]) => ({ id, title: page.history.at(-1)!.title }));
    });
  },
});

knowledge.queries.set("page.search", {
  permission: "page.read", schema: object({ query: string }), outputSchema: summaries,
  run(space, input, actor, principal) {
    return space.readTransaction(() => {
      const terms = [...new Set((input.query as string).toLowerCase().match(/[\p{L}\p{N}]+/gu))];
      if (!terms.length) return [];
      const hits = [];
      for (const [id, page] of visiblePages(space, actor, principal)) {
        const { title, body } = page.history.at(-1)!;
        const heading = title.toLowerCase();
        const text = body.toLowerCase();
        let score = 0;
        for (const term of terms) score += Number(heading.includes(term)) * 2 + Number(text.includes(term));
        if (score) hits.push({ id, title, score, snippet: snippet(body, text, terms) });
      }
      return hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    });
  },
});

// The text around the first matching word, cut on whole characters.
function snippet(body: string, text: string, terms: readonly string[]) {
  const found = terms.map(term => text.indexOf(term)).filter(at => at >= 0);
  const start = Math.max(0, (found.length ? Math.min(...found) : 0) - 40);
  return Array.from(body).slice(start, start + 160).join("");
}
