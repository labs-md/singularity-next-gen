import { defineModule, kernelRecords, rebuild, type Actor, type ModuleRoute, type ContextContribution, type ProjectionEvent, type Projection, type Space } from "@singularity/kernel";
import { BlockList, isIPv4 } from "node:net";
import { object, record, string, strings } from "../schema";

// URL canonicalizes numeric IPv4 spellings before this check. BlockList also
// matches IPv4 subnets against their IPv4-mapped IPv6 representations.
const localNetworks = new BlockList();
function blockIPv4(prefix: number[], bits: number) {
  const octets = [...prefix, 0, 0, 0, 0].slice(0, 4);
  localNetworks.addSubnet(octets.join("."), bits, "ipv4");
}
blockIPv4([0], 8);
blockIPv4([10], 8);
blockIPv4([100, 64], 10);
blockIPv4([127], 8);
blockIPv4([169, 254], 16);
blockIPv4([172, 16], 12);
blockIPv4([192, 168], 16);
blockIPv4([198, 18], 15);
blockIPv4([224], 4);
blockIPv4([240], 4);
// IPv6: unspecified and IPv4-compatible, IPv4-translated, NAT64 and 6to4 (all can embed a local IPv4 address),
// unique local, link-local, old site-local and multicast.
for (const [prefix, bits] of [["::", 96], ["::ffff:0:0:0", 96], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) localNetworks.addSubnet(prefix, bits, "ipv6");

function localHost(hostname: string) {
  if (hostname.startsWith("[")) return localNetworks.check(hostname.slice(1, -1), "ipv6");
  const host = hostname.replace(/\.+$/, "");
  return host === "localhost" || host.endsWith(".localhost") || (isIPv4(host) && localNetworks.check(host));
}

function externalAddress(value: string) {
  if (value.length > 2048 || /[^\x21-\x7e]|\\/.test(value) || !/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !localHost(url.hostname);
  } catch {
    return false;
  }
}

function removed(input: { item: string; id: string }, moderated: boolean) {
  return { events: [{ type: "comment.removed", stream: stream("comment", input.item, input.id), v: 2, data: { ...input, moderated } }] };
}

// When throughSeq is supplied, evaluate the item and its permissions at that sequence.
export type ItemReader = (space: Space, id: string, actor: Actor, principal: string | null, throughSeq?: number) => boolean;
const target = { item: string, id: string };
const key = object(target);
const revision = { ...object({ ...target, body: string, mentions: strings }), optional: ["mentions"] } as const;
const attachment = object({ ...target, address: string, sha256: string });
const removal = object({ ...target, reason: string });
const moderation = {
  ...object({ ...target, kind: { type: "enum", values: ["attachment"] }, reason: string }),
  optional: ["kind", "reason"],
} as const;
const mention = object({ ...target, recipient: string, principals: strings });
interface Revision { body: string; mentions: string[]; version: number }
interface Comment { id: string; author: string; principal: string; history: Revision[]; removed: boolean }
interface Attachment { id: string; address: string; sha256: string }
type StoredAttachment = { id: string; author: string; principal: string; file: Attachment | null };
interface Thread { comments: Comment[]; attachments: StoredAttachment[] }
const empty = (): Thread => ({ comments: [], attachments: [] });
const threads: Projection<Map<string, Thread>> = {
  init: () => new Map(),
  apply(state, event) {
    if (!["comment.added", "comment.edited", "comment.removed", "attachment.added", "attachment.removed"]
      .includes(event.type)) return state;
    const { item, id } = event.data as { item: string; id: string };
    const thread = state.get(item) ?? empty();
    let { comments, attachments } = thread;
    if (event.type === "attachment.added") {
      const { address, sha256 } = event.data as Attachment;
      attachments = [...attachments, {
        id, author: event.actor.id, principal: event.principal ?? event.actor.id, file: { id, address, sha256 },
      }];
    } else if (event.type === "attachment.removed") {
      attachments = attachments.map(a => a.id === id ? { ...a, file: null } : a);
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

function removeAttachment(thread: Thread | undefined, item: string, id: string, reason: string | undefined,
  author?: { id: string; principal: string }) {
  const entry = thread?.attachments.find(a => a.id === id);
  if (!entry?.file || (author && (entry.author !== author.id || entry.principal !== author.principal))) {
    return { refusal: "Attachment unavailable." };
  }
  if (!reason?.trim()) return { refusal: "Expected a removal reason." };
  return record("attachment.removed", stream("attachment", item, id), { item, id, reason, moderated: !author });
}

function stream(kind: string, item: string, id: string) {
  return kind + ":" + JSON.stringify([item, id]);
}

type Mention = { item: string; id: string; recipient: string };
const receipt = object({ ...target, notice: string });

interface Notice { event: ProjectionEvent; readBy: string[] }
const inbox: Projection<Map<string, Notice>> = {
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "comment.mentioned") return new Map(state).set(event.stream, { event, readBy: [] });
    if (event.type === "mention.read") {
      const { notice } = event.data as { notice: string };
      const entry = state.get(notice);
      if (entry) return new Map(state).set(notice, { ...entry, readBy: [...entry.readBy, event.principal ?? event.actor.id] });
    }
    return state;
  },
};

type ReadItem = (space: Space, item: string, actor: Actor, principal: string | null, throughSeq?: number) => boolean;

export function itemRoute(route: ModuleRoute, canRead: ReadItem): ModuleRoute {
  return { ...route, run(space, command, approved) {
    const { item } = command.input as { item: string };
    if (!canRead(space, item, command.actor, command.principal)) return { refusal: "Item unavailable." };
    return route.run(space, command, approved);
  } };
}

export function createDiscussion(readers: ReadonlyMap<string, ItemReader>) {
  function canRead(space: Space, item: string, actor: Actor, principal: string | null, throughSeq?: number) {
    const split = item.indexOf(":");
    return split > 0 && !!readers.get(item.slice(0, split))?.(space, item.slice(split + 1), actor, principal, throughSeq);
  }
  function eligible(space: Space, event: ProjectionEvent, actor: Actor, principal: string | null) {
    const { item, recipient } = event.data as Mention;
    if (actor.id !== recipient || actor.id === event.actor.id || !["person", "agent"].includes(actor.kind)) return false;
    return [event.seq, undefined].every(throughSeq => {
      const records = kernelRecords(space, { throughSeq });
      const permitted = actor.kind === "person"
        ? (principal === null || principal === actor.id) && records.personPermits(actor.id, "discussion.read")
        : principal !== null && records.delegationPermits(actor.id, principal, "discussion.read");
      return permitted && canRead(space, item, actor, principal, throughSeq);
    });
  }
  function visible(space: Space, entry: Notice, actor: Actor, principal: string | null, state: Map<string, Thread>) {
    const { item, id } = entry.event.data as Mention;
    return !entry.readBy.includes(principal ?? actor.id) && eligible(space, entry.event, actor, principal)
      && !!state.get(item)?.comments.some(c => c.id === id && !c.removed);
  }
  const module = defineModule({
    name: "discussion", projections: { threads, inbox },
    queries: { inbox: {
      name: "discussion.mentions", permission: "discussion.read", schema: object({}), outputSchema: { type: "array" },
      run(space, _input, actor, principal) {
        const state = rebuild(space, threads);
        return [...rebuild(space, inbox)].filter(([, entry]) => visible(space, entry, actor, principal, state))
          .map(([notice, entry]) => { const { item, id } = entry.event.data as Mention; return { notice, item, id }; });
      },
    }, threads: {
      name: "discussion.read", permission: "discussion.read", schema: object({ item: string }),
      outputSchema: { anyOf: [{ type: "null" }, { type: "object", required: ["comments", "attachments"] }] },
      run(space, input, actor, principal) {
        const item = input.item as string;
        if (!canRead(space, item, actor, principal)) return null;
        const thread = rebuild(space, threads).get(item) ?? empty();
        const linked = item.startsWith("task:") && space.readLatest({ stream: item }).find(e => e.type === "task.routed");
        const related = linked && (linked.data as { item: string }).item;
        return {
          ...(related && canRead(space, related, actor, principal) ? { related } : {}),
          comments: thread.comments.filter(c => !c.removed),
          attachments: thread.attachments.flatMap(a => a.file ? [a.file] : []),
        };
      },
    } },
    events: {
      "comment.added": { v: 1, schema: revision }, "comment.edited": { v: 1, schema: revision },
      "comment.removed": [{ v: 1, schema: key }, { v: 2, schema: object({ ...target, moderated: { type: "boolean" } }),
        upcast: old => ({ ...(old as object), moderated: false }) }], "attachment.added": { v: 1, schema: attachment },
      "comment.mentioned": [{ v: 1, schema: mention }, { v: 2, schema: object({ ...target, recipient: string }),
        upcast: old => { const { item, id, recipient } = old as Mention; return { item, id, recipient }; } }],
      "attachment.removed": { v: 1, schema: object({ ...target, reason: string, moderated: { type: "boolean" } }) },
      "mention.read": { v: 1, schema: receipt },
    },
    commands: {
      "mention.read": { schema: receipt, decide(_state, { input }) {
        return record("mention.read", input.notice, input);
      } },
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
      "attachment.remove": { schema: removal, decide({ threads }, { input, actor, principal }) {
        return removeAttachment(threads.get(input.item), input.item, input.id, input.reason,
          { id: actor.id, principal: principal ?? actor.id });
      } },
      "comment.moderate": { schema: moderation, decide({ threads }, { input }) {
        if (input.kind === "attachment") {
          return removeAttachment(threads.get(input.item), input.item, input.id, input.reason);
        }
        if (input.reason !== undefined) return { refusal: "Expected an attachment target." };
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
    routes.set(type, itemRoute({ ...route, run(space, command, approved) {
      const { item, id, mentions = [], notice } = command.input as { item: string; id: string; mentions?: string[]; notice?: string };
      if (type === "mention.read") {
        const entry = rebuild(space, inbox).get(notice!);
        const mention = entry?.event.data as Mention | undefined;
        if (!entry || mention?.item !== item || mention.id !== id || !visible(space, entry, command.actor, command.principal, rebuild(space, threads))) {
          return { refusal: "Mention unavailable." };
        }
      }
      let decision = route.run(space, command, approved);
      if (type === "comment.remove" && "refusal" in decision) {
        const records = kernelRecords(space);
        const permits = command.actor.kind === "person" ? records.personPermits(command.actor.id, "comment.moderate")
          : !!command.principal && records.delegationPermits(command.actor.id, command.principal, "comment.moderate");
        if (permits) decision = module.routes.get("comment.moderate")!.run(space, command, approved);
      }
      if ("refusal" in decision || !mentions.length) return decision;
      const previous = new Set<string>();
      if (type === "comment.edit") {
        const comment = rebuild(space, threads).get(item)?.comments.find(c => c.id === id);
        for (const revision of comment?.history ?? []) {
          for (const recipient of revision.mentions) previous.add(recipient);
        }
      }
      const events = [...decision.events];
      for (const recipient of new Set(mentions)) {
        if (!previous.has(recipient)) events.push({ type: "comment.mentioned", v: 2,
          stream: stream("mention", command.id, recipient), data: { item, id, recipient } });
      }
      return { ...decision, events };
    } }, canRead));
  }
  const context: Record<string, ContextContribution> = {
    "comment.mentioned": {
      describe(event) {
        const { item, id } = event.data as Mention;
        return { source: item, title: "Comment mention", body: id, role: "discussion.read" };
      },
      canRead(space, event, actor, principal) {
        const entry = rebuild(space, inbox).get(event.stream);
        return !!entry && visible(space, entry, actor, principal, rebuild(space, threads));
      },
    },
  };
  return { ...module, routes, canRead, context };
}

function editable(thread: Thread | undefined, id: string, actor: Actor, principal: string | null) {
  return thread?.comments.some(c => c.id === id && !c.removed && c.author === actor.id && c.principal === (principal ?? actor.id));
}

export function matchesAttachment(attachment: Attachment, bytes: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === attachment.sha256;
}
