import { defineModule, kernelRecords, rebuild, type Actor, type ModuleRoute, type Projection, type Space } from "@singularity/kernel";
import { object, record, string, strings } from "../schema";

function externalAddress(value: string) {
  if (value.length > 2048 || /[^\x21-\x7e]|\\/.test(value) || !/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function removed(input: { item: string; id: string }, moderated: boolean) {
  return { events: [{ type: "comment.removed", stream: stream("comment", input.item, input.id), v: 2, data: { ...input, moderated } }] };
}

export type ItemReader = (space: Space, id: string, actor: Actor, principal: string | null) => boolean;
const target = { item: string, id: string };
const key = object(target);
const revision = { ...object({ ...target, body: string, mentions: strings }), optional: ["mentions"] } as const;
const attachment = object({ ...target, address: string, sha256: string });
const mention = object({ ...target, recipient: string, principals: strings });
interface Revision { body: string; mentions: string[]; version: number }
interface Comment { id: string; author: string; principal: string; history: Revision[]; removed: boolean }
interface Attachment { id: string; address: string; sha256: string }
interface Thread { comments: Comment[]; attachments: Attachment[] }
const empty = (): Thread => ({ comments: [], attachments: [] });
const threads: Projection<Map<string, Thread>> = {
  init: () => new Map(),
  apply(state, event) {
    if (!["comment.added", "comment.edited", "comment.removed", "attachment.added"].includes(event.type)) return state;
    const { item, id } = event.data as { item: string; id: string };
    const thread = state.get(item) ?? empty();
    let { comments, attachments } = thread;
    if (event.type === "attachment.added") {
      const { address, sha256 } = event.data as Attachment;
      attachments = [...attachments, { id, address, sha256 }];
    } else if (event.type === "comment.removed") {
      comments = comments.map(c => c.id === id ? { ...c, removed: true } : c);
    } else {
      const { body, mentions = [] } = event.data as Revision;
      const change = { body, mentions, version: event.streamVersion };
      comments = event.type === "comment.added"
        ? [...comments, { id, author: event.actor.id, principal: event.principal ?? event.actor.id, history: [change], removed: false }]
        : comments.map(c => c.id === id ? { ...c, history: [...c.history, change] } : c);
    }
    return new Map(state).set(item, { comments, attachments });
  },
};

function stream(kind: string, item: string, id: string) {
  return kind + ":" + JSON.stringify([item, id]);
}

export function createDiscussion(readers: ReadonlyMap<string, ItemReader>) {
  function canRead(space: Space, item: string, actor: Actor, principal: string | null) {
    const split = item.indexOf(":");
    return split > 0 && !!readers.get(item.slice(0, split))?.(space, item.slice(split + 1), actor, principal);
  }
  const module = defineModule({
    name: "discussion", projections: { threads },
    queries: { threads: {
      name: "discussion.read", permission: "discussion.read", schema: object({ item: string }),
      outputSchema: { anyOf: [{ type: "null" }, { type: "object", required: ["comments", "attachments"] }] },
      run(space, input, actor, principal) {
        const item = input.item as string;
        if (!canRead(space, item, actor, principal)) return null;
        const thread = rebuild(space, threads).get(item) ?? empty();
        return { comments: thread.comments.filter(c => !c.removed), attachments: thread.attachments };
      },
    } },
    events: {
      "comment.added": { v: 1, schema: revision }, "comment.edited": { v: 1, schema: revision },
      "comment.removed": [{ v: 1, schema: key }, { v: 2, schema: object({ ...target, moderated: { type: "boolean" } }),
        upcast: old => ({ ...(old as object), moderated: false }) }], "attachment.added": { v: 1, schema: attachment },
      "comment.mentioned": { v: 1, schema: mention },
    },
    commands: {
      "comment.add": { schema: revision, decide({ threads }, { input }) {
        if (!input.id.trim() || threads.get(input.item)?.comments.some(c => c.id === input.id)) return { refusal: "Expected a new comment id." };
        if (input.body.length > 16384 || !input.body.trim()) return { refusal: "Expected comment text." };
        return record("comment.added", stream("comment", input.item, input.id), input);
      } },
      "comment.edit": { schema: revision, decide({ threads }, { input, actor, principal }) {
        if (!editable(threads.get(input.item), input.id, actor, principal)) return { refusal: "Comment unavailable." };
        if (input.body.length > 16384 || !input.body.trim()) return { refusal: "Expected comment text." };
        return record("comment.edited", stream("comment", input.item, input.id), input);
      } },
      "comment.remove": { schema: key, decide({ threads }, { input, actor, principal }) {
        if (!editable(threads.get(input.item), input.id, actor, principal)) return { refusal: "Comment unavailable." };
        return removed(input, false);
      } },
      "comment.moderate": { schema: key, decide({ threads }, { input }) {
        if (!threads.get(input.item)?.comments.some(c => c.id === input.id && !c.removed)) return { refusal: "Comment unavailable." };
        return removed(input, true);
      } },
      "attachment.add": { schema: attachment, decide({ threads }, { input }) {
        if (!input.id.trim() || threads.get(input.item)?.attachments.some(a => a.id === input.id)) return { refusal: "Expected a new attachment id." };
        if (!externalAddress(input.address) || !/^[a-f0-9]{64}$/.test(input.sha256)) return { refusal: "Expected an address and SHA-256 digest." };
        return record("attachment.added", stream("attachment", input.item, input.id), input);
      } },
    },
  });
  // Intake holds the write transaction while checking the parent and recording the revision.
  const routes = new Map<string, ModuleRoute>();
  for (const [type, route] of module.routes) {
    routes.set(type, { ...route, run(space, command, approved) {
      const { item, id, mentions = [] } = command.input as { item: string; id: string; mentions?: string[] };
      if (!canRead(space, item, command.actor, command.principal)) return { refusal: "Item unavailable." };
      let decision = route.run(space, command, approved);
      if (type === "comment.remove" && "refusal" in decision) {
        const records = kernelRecords(space);
        const permits = command.actor.kind === "person" ? records.personPermits(command.actor.id, "comment.moderate")
          : !!command.principal && records.delegationPermits(command.actor.id, command.principal, "comment.moderate");
        if (permits) decision = module.routes.get("comment.moderate")!.run(space, command, approved);
      }
      if ("refusal" in decision || !mentions.length) return decision;
      const events = [...decision.events];
      const records = kernelRecords(space);
      for (const recipient of new Set(mentions)) {
        const identity = records.identity(recipient);
        if (!identity?.active || (identity.kind !== "agent" && identity.kind !== "person")) continue;
        const actor = { id: recipient, kind: identity.kind };
        const candidates = identity.kind === "person" ? [recipient] : records.identities();
        const principals = candidates.filter(person => canRead(space, item, actor, person));
        if (principals.length) events.push(...record("comment.mentioned", stream("mention", command.id, recipient),
          { item, id, recipient, principals }).events);
      }
      return { events };
    } });
  }
  return { ...module, routes, canRead };
}

function editable(thread: Thread | undefined, id: string, actor: Actor, principal: string | null) {
  return thread?.comments.some(c => c.id === id && !c.removed && c.author === actor.id && c.principal === (principal ?? actor.id));
}

export function matchesAttachment(attachment: Attachment, bytes: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === attachment.sha256;
}
