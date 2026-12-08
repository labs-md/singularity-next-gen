import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel, rebuild, type Command } from "@singularity/kernel";
import { crm, discussion, erp, knowledge, matchesAttachment, readPage, work } from "./index";

let dir: string;
let kernel: ReturnType<typeof openKernel>;
let seq: number;
const owner = { kind: "person", id: "owner" } as const;
const agent = { kind: "agent", id: "worker" } as const;

function send(type: string, input: unknown, changes: Partial<Command> = {}) {
  return kernel.intake({ id: "command-" + ++seq, type, input, actor: owner, principal: null,
    intent: { id: "goal" }, expects: {}, ...changes });
}
async function accept(type: string, input: unknown, changes?: Partial<Command>) {
  const result = await send(type, input, changes);
  expect(result.status).toBe("accepted");
}
async function refuse(type: string, input: unknown, changes?: Partial<Command>) {
  const before = kernel.space.read().length;
  expect((await send(type, input, changes)).status).toBe("refused");
  expect(kernel.space.read()).toHaveLength(before);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "modules-"));
  seq = 0;
  kernel = openKernel(join(dir, "space.db"), [work, knowledge, crm, erp, discussion], {
    clock: () => new Date(0), idGenerator: () => "event-" + ++seq,
  });
  kernel.bootstrap(owner.id);
  await accept("intent.set", { id: "goal", goal: "Finish work", why: "Deliver",
    check: "Review proof", owner: owner.id, whatWouldChange: "New evidence" }, { intent: null });
  await accept("currency.set", { currency: "GTQ" });
  await accept("identity.register", { id: agent.id, kind: agent.kind });
});
afterEach(() => {
  kernel.space.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a thread checks the parent on every command and read", async () => {
  const item = "page:guide";
  const key = { item, id: "note" };
  const note = { ...key, body: "First revision" };
  const reader = { id: "reader", kind: "person" } as const;
  const read = (actor: Command["actor"], item = key.item, principal: string | null = null) =>
    discussion.queries.get("discussion.read")!.run(kernel.space, { item }, actor, principal);
  await accept("identity.register", reader);
  await accept("role.set", { id: "staff", permits: ["comment.add", "comment.edit", "comment.remove", "attachment.add", "page.read"] });
  await accept("identity.assign", { id: reader.id, roles: ["staff"] });
  await accept("page.create", { id: "guide", title: "Guide", body: "", readRoles: [] });
  await accept("task.create", { id: "guide", definitionOfDone: "Check the guide" });
  for (const item of ["page:missing", "unknown:guide", "guide"]) await refuse("comment.add", { ...note, item });
  await refuse("comment.add", note, { actor: reader });
  await refuse("comment.add", { ...note, item: "task:guide" }, { actor: reader });
  await accept("comment.add", { ...note, item: "task:guide" });
  expect(read(reader, "task:guide")).toBeNull();
  expect(read(owner, "task:guide")).toMatchObject({ comments: [{ id: key.id }] });
  await refuse("comment.add", { ...note, id: " " });
  await refuse("comment.add", { ...note, body: "" });
  await accept("comment.add", note);
  await refuse("comment.add", note);
  const bytes = new TextEncoder().encode("File contents");
  const file = { ...key, address: "https://example.org/guide", sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
  await refuse("attachment.add", file, { actor: reader });
  await refuse("attachment.add", { ...file, address: "data:text/plain,inline" });
  await refuse("attachment.add", { ...file, sha256: "invalid" });
  await refuse("attachment.add", { ...file, id: "" });
  await accept("attachment.add", file);
  await refuse("attachment.add", file);
  expect(read(reader)).toBeNull();
  expect(matchesAttachment(file, bytes)).toBe(true);
  expect(matchesAttachment({ ...file, sha256: "0".repeat(64) }, bytes)).toBe(false);
  expect(matchesAttachment(file, new Uint8Array())).toBe(false);
  await accept("page.setpermissions", { id: "guide", readRoles: ["staff"] });
  await refuse("comment.edit", note, { actor: reader });
  await refuse("comment.remove", key, { actor: reader });
  await refuse("comment.edit", { ...note, body: " " });
  await accept("comment.edit", { ...note, body: "Second revision" });
  expect(read(reader)).toMatchObject({ comments: [{ history: [{ body: note.body }, { body: "Second revision" }] }],
    attachments: [{ address: file.address, sha256: file.sha256 }] });
  await accept("comment.remove", key);
  expect(read(reader)).toMatchObject({ comments: [] });
  await refuse("comment.edit", note);
  await refuse("comment.remove", key);
  await refuse("comment.add", note);
  await accept("page.setpermissions", { id: "guide", readRoles: [] });
  expect(read(reader)).toBeNull();
});

test("moderators can remove a departed author's comment", async () => {
  const author = { id: "author", kind: "person" } as const;
  const moderator = { id: "moderator", kind: "person" } as const;
  for (const actor of [author, moderator]) await accept("identity.register", actor);
  await accept("role.set", { id: "writer", permits: ["work.tasks", "comment.add"] });
  await accept("role.set", { id: "mod", permits: ["work.tasks", "comment.moderate", "comment.edit"] });
  await accept("identity.assign", { id: author.id, roles: ["writer"] });
  await accept("identity.assign", { id: moderator.id, roles: ["mod"] });
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  const key = { item: "task:test", id: "one" };
  const note = { ...key, body: "Review" };
  await accept("comment.add", note, { actor: author });
  await accept("comment.add", { ...note, id: "two" }, { actor: author });
  await accept("identity.deactivate", { id: author.id });
  await refuse("comment.edit", note, { actor: moderator });
  await accept("comment.moderate", key, { actor: moderator });
  await accept("comment.remove", { ...key, id: "two" });
  expect(kernel.space.read().filter(e => e.type === "comment.removed")).toMatchObject([
    { actor: moderator, data: { moderated: true } }, { actor: owner, data: { moderated: true } },
  ]);
});

test("attachments require an absolute HTTPS URL without credentials", async () => {
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  const file = { item: "task:test", id: "file", sha256: "a".repeat(64) };
  for (const address of ["file:///document", "javascript:alert(1)", "data:text/plain,x", "docs/file",
    "C:\\docs\\file", "https://user@example.org/doc", "https://example.org/\nfile", "https://example.org/" + "a".repeat(2048)]) {
    await refuse("attachment.add", { ...file, address });
  }
  await refuse("attachment.add", { ...file, address: "https://example.org", sha256: "A".repeat(64) });
});

const fileKey = { item: "task:test", id: "file" };
const sampleFile = { ...fileKey, address: "https://example.org/file?token=example", sha256: "a".repeat(64) };
const reader = { id: "reader", kind: "person" } as const;

async function prepareThread(permits: string[]) {
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  await accept("identity.register", reader);
  await accept("role.set", { id: "reader", permits });
  await accept("identity.assign", { id: reader.id, roles: ["reader"] });
}

function cards(actor: Command["actor"]) {
  return discussion.queries.get("discussion.mentions")!.run(kernel.space, {}, actor, null) as
    { item: string; id: string; notice: string }[];
}

test("the attachment author can withdraw a link and must give a reason", async () => {
  await prepareThread(["work.tasks", "attachment.add", "attachment.remove"]);
  await accept("attachment.add", sampleFile, { actor: reader });
  const removal = { ...fileKey, reason: "Replaced" };
  await refuse("attachment.remove", { ...removal, reason: " " }, { actor: reader });
  await accept("attachment.remove", removal, { actor: reader });
  await refuse("attachment.remove", removal, { actor: reader });
  await refuse("attachment.add", sampleFile, { actor: reader });
  const read = discussion.queries.get("discussion.read")!;
  expect(read.run(kernel.space, { item: fileKey.item }, owner, null)).toMatchObject({ attachments: [] });
  const events = kernel.space.read().filter(e => e.type.startsWith("attachment."));
  expect(events.map(e => e.data)).toEqual([sampleFile, { ...removal, moderated: false }]);
  expect(events[1].actor).toEqual(reader);
});

test("attachment moderation requires authority and access to the item", async () => {
  await prepareThread(["attachment.remove", "work.tasks"]);
  await accept("attachment.add", sampleFile);
  await accept("comment.add", { ...fileKey, body: "Same id" });
  const removal = { ...fileKey, reason: "Outdated" };
  await refuse("attachment.remove", removal, { actor: reader });
  const moderate = { ...removal, kind: "attachment" };
  await accept("role.set", { id: "reader", permits: ["comment.moderate"] });
  await refuse("comment.moderate", moderate, { actor: reader });
  await accept("role.set", { id: "reader", permits: ["comment.moderate", "work.tasks"] });
  await accept("comment.moderate", moderate, { actor: reader });
  expect(kernel.space.read().at(-1)).toMatchObject({ type: "attachment.removed", actor: reader });
  expect(kernel.space.read().at(-1)?.data).toEqual({ ...removal, moderated: true });
  const read = discussion.queries.get("discussion.read")!;
  expect(read.run(kernel.space, { item: fileKey.item }, owner, null)).toMatchObject({
    attachments: [], comments: [{ id: fileKey.id }],
  });
});

test.each([
  "LOCALHOST.", "files.localhost", "127.1", "169.254.0.1", "10.1", "172.16.1", "192.168.1",
  "2130706433", "0x7f000001", "0177.0.0.1", "[::1]", "[fe80::1]", "[febf::1]", "[fc00::1]", "[fdff::1]",
  "[::ffff:127.0.0.1]", "[::ffff:c0a8:1]", "localhost..", "foo.localhost..", "[::127.0.0.1]", "[::ffff:0:7f00:1]",
  "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "[fec0::1]", "224.0.0.1", "[ff02::1]", "255.255.255.255", "198.18.0.1",
])("attachment.add refuses local host %s", async host => {
  await prepareThread([]);
  await refuse("attachment.add", { ...sampleFile, address: "https://" + host + "/file" });
});

test("attachments accept public IPv4, IPv6, mapped addresses and DNS names", async () => {
  await prepareThread([]);
  for (const host of ["192.0.2.1", "[2001:db8::1]", "[::ffff:c000:201]", "localhost.example.org"]) {
    await accept("attachment.add", { ...sampleFile, id: host, address: "https://" + host });
  }
});

test("dropping and restoring a mention only notifies once per comment", async () => {
  await prepareThread(["work.tasks", "discussion.read"]);
  const note = { ...fileKey, body: "Review", mentions: [reader.id] };
  await accept("comment.add", note);
  await accept("comment.edit", { ...note, mentions: [] });
  await accept("comment.edit", note);
  await accept("comment.add", { ...note, id: "second" });
  expect(cards(reader).map(card => card.id)).toEqual([note.id, "second"]);
});

test("moderation respects the agent cap and moderator item access", async () => {
  await prepareThread(["comment.moderate"]);
  await accept("comment.add", { ...fileKey, body: "Review" });
  await refuse("comment.moderate", fileKey, { actor: reader });
  const grant = { agent: agent.id, principal: owner.id };
  const acting = { actor: agent, principal: owner.id };
  await accept("delegation.grant", { ...grant, cap: ["work.tasks", "comment.remove"] });
  await refuse("comment.remove", fileKey, acting);
  await refuse("comment.moderate", fileKey, acting);
  await accept("delegation.grant", { ...grant, cap: ["work.tasks", "comment.moderate"] });
  await accept("comment.moderate", fileKey, acting);
});

test("mention cards exclude self and deactivated recipients and only the recipient can acknowledge", async () => {
  await prepareThread(["work.tasks", "discussion.read"]);
  await accept("comment.add", { ...fileKey, body: "Review", mentions: [owner.id, reader.id] });
  expect(cards(owner)).toEqual([]);
  const [card] = cards(reader);
  expect(card.id).toBe(fileKey.id);
  await refuse("mention.read", card);
  expect(cards(reader)).toEqual([card]);
  await accept("identity.deactivate", { id: reader.id });
  expect(cards(reader)).toEqual([]);
});

test("a restart preserves the acknowledged notice and an unchanged mention produces no duplicate", async () => {
  await prepareThread(["work.tasks", "discussion.read", "mention.read"]);
  const note = { ...fileKey, body: "Review", mentions: [reader.id] };
  await accept("comment.add", note);
  await accept("mention.read", cards(reader)[0], { actor: reader });
  kernel.space.close();
  kernel = openKernel(join(dir, "space.db"), [work, knowledge, crm, erp, discussion]);
  await accept("comment.edit", note);
  expect(cards(reader)).toEqual([]);
  expect(kernel.space.read().filter(e => e.type === "comment.mentioned")).toHaveLength(1);
});

test("comment text has a size limit on add and edit", async () => {
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  const note = { item: "task:test", id: "note", body: "a".repeat(16385) };
  await refuse("comment.add", note);
  await accept("comment.add", { ...note, body: "a".repeat(16384) });
  await refuse("comment.edit", note);
});

test("the discussion wrapper passes approval to its command route", async () => {
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  const route = discussion.routes.get("comment.add")!;
  const { itemRoute } = await import("./discussion");
  const inner = { ...route, run: mock(route.run) };
  const command = { id: "approval", actor: owner, principal: null, intent: { id: "goal" }, type: "comment.add",
    expects: {}, input: { item: "task:test", id: "one", body: "Review" } };
  itemRoute(inner, discussion.canRead).run(kernel.space, command, true);
  expect(inner.run).toHaveBeenCalledWith(kernel.space, command, true);
});

test("offline mention cards require discussion access then and now", async () => {
  const reader = { id: "reader", kind: "person" } as const;
  const unread = () => discussion.queries.get("discussion.mentions")!.run(kernel.space, {}, reader, null);
  await accept("identity.register", reader);
  const permits = ["work.tasks", "mention.read"];
  await accept("role.set", { id: "staff", permits });
  await accept("identity.assign", { id: reader.id, roles: ["staff"] });
  await accept("task.create", { id: "test", definitionOfDone: "Reviewed" });
  const note = { item: "task:test", id: "one", body: "Review", mentions: [reader.id] };
  await accept("comment.add", note);
  await accept("role.set", { id: "staff", permits: [...permits, "discussion.read"] });
  expect(unread()).toEqual([]);
  await accept("comment.add", { ...note, id: "two" });
  await accept("comment.edit", { ...note, id: "two" });
  const cards = unread() as { item: string; id: string; notice: string }[];
  expect(cards).toMatchObject([{ item: note.item, id: "two" }]);
  await accept("role.set", { id: "staff", permits });
  expect(unread()).toEqual([]);
  await accept("role.set", { id: "staff", permits: [...permits, "discussion.read"] });
  await accept("mention.read", cards[0], { actor: reader });
  expect(unread()).toEqual([]);
});

test("mention push checks the recipient and current parent access at delivery", async () => {
  const { createDriver, SpaceContext } = await import("../context");
  const modules = kernel.modules.map(module => module === discussion ? { ...module, name: "threads" } : module);
  const context = new SpaceContext({ ...kernel, modules });
  const driver = createDriver(context);
  const seen: string[] = [];
  const watch = (id: string, principal?: string) => driver.push({ who: { id, principal }, types: ["comment.mentioned"] },
    card => { seen.push(id + "/" + card.item.body); });
  await accept("identity.register", { id: "reader", kind: "person" });
  await accept("role.set", { id: "staff", permits: ["page.read", "discussion.read"] });
  await accept("identity.assign", { id: "reader", roles: ["staff"] });
  await accept("delegation.grant", { agent: agent.id, principal: owner.id, cap: ["page.read", "discussion.read"] });
  await accept("page.create", { id: "guide", title: "Guide", body: "", readRoles: [] });
  watch("reader");
  watch(agent.id, owner.id);
  watch(owner.id);
  const note = { id: "first", item: "page:guide", body: "Review", mentions: [agent.id, agent.id, "reader", "unknown"] };
  const result = await send("comment.add", note);
  const expected = [agent.id, "reader", "unknown"].map(recipient => ({ id: note.id, item: note.item, recipient }));
  expect(result.status === "accepted" && result.events.filter(e => e.type === "comment.mentioned").map(e => e.data)).toEqual(expected);
  expect(kernel.space.read().filter(e => e.type === "comment.mentioned").map(e => e.data)).toEqual(expected);
  await accept("page.setpermissions", { id: "guide", readRoles: ["staff"] });
  await context.flush();
  expect(seen).toEqual(["worker/first"]);
  expect(await driver.recall({ id: "reader" }, "mention")).toEqual([]);
  await accept("comment.edit", { ...note, mentions: [agent.id] });
  await accept("comment.edit", { ...note, mentions: ["reader", agent.id] });
  await context.flush();
  expect(seen).toEqual(["worker/first"]);
  await accept("comment.add", { ...note, id: "fresh", mentions: ["reader", agent.id] });
  await accept("delegation.revoke", { agent: agent.id, principal: owner.id });
  await context.flush();
  expect(seen).toEqual(["worker/first", "reader/fresh"]);
  await accept("comment.add", { ...note, id: "second", mentions: ["reader"] });
  await accept("page.setpermissions", { id: "guide", readRoles: [] });
  await context.flush();
  expect(seen).toHaveLength(2);
  await accept("page.setpermissions", { id: "guide", readRoles: ["staff"] });
  await accept("comment.edit", { ...note, mentions: ["reader"] });
  await accept("comment.remove", { id: note.id, item: note.item });
  await context.flush();
  expect(seen).toHaveLength(2);
  context.close();
});

test("records parties, message values and deal stages at each version", async () => {
  const party = { id: "customer", name: "Customer", kind: "person" } as const;
  const conversation = { id: "inquiry", party: party.id };
  const message = { id: conversation.id, text: "See previous message", values: { guests: 12, options: ["morning"] } };
  const deal = { id: "order", party: party.id, stage: "lead" };
  await refuse("conversation.open", conversation);
  await refuse("deal.open", deal);
  await refuse("conversation.record", message);
  await refuse("deal.stage", { id: deal.id, stage: "won" });
  await refuse("party.create", { ...party, kind: "unknown" });
  await refuse("party.create", { ...party, name: " " });
  await accept("party.create", party);
  await refuse("party.create", party);
  const organization = { ...party, id: "supplier", kind: "organization" } as const;
  await accept("party.create", organization);
  expect([...rebuild(kernel.space, crm.projections.parties).values()]).toEqual([party, organization]);
  await accept("conversation.open", conversation);
  await refuse("conversation.open", conversation);
  await refuse("conversation.record", { ...message, values: [] });
  await refuse("conversation.record", { ...message, text: "" });
  await accept("conversation.record", message);
  await accept("conversation.record", { ...message, values: { guests: 8 } });
  expect(rebuild(kernel.space, crm.projections.conversations).get(conversation.id)).toEqual({
    ...conversation, messages: [
      { text: message.text, values: message.values }, { text: message.text, values: { guests: 8 } },
    ],
  });
  await refuse("deal.open", { ...deal, stage: "" });
  await refuse("deal.open", { ...deal, stage: "won" });
  await accept("deal.open", deal);
  const throughSeq = kernel.space.read().at(-1)!.seq;
  await refuse("deal.open", deal);
  // Only the standard pipeline: lead, qualified, proposal, then won or lost. Won and lost are final.
  for (const stage of ["", "banana", "won", "proposal", "lead"]) await refuse("deal.stage", { id: deal.id, stage });
  for (const stage of ["qualified", "proposal", "qualified", "proposal", "won"]) await accept("deal.stage", { id: deal.id, stage });
  for (const stage of ["lost", "lead", "qualified"]) await refuse("deal.stage", { id: deal.id, stage });
  expect(rebuild(kernel.space, crm.projections.deals, { throughSeq }).get(deal.id)).toEqual(deal);
  expect(rebuild(kernel.space, crm.projections.deals).get(deal.id)).toEqual({ ...deal, stage: "won" });
  await accept("deal.open", { ...deal, id: "second" });
  await accept("deal.stage", { id: "second", stage: "lost" });
  await refuse("deal.stage", { id: "second", stage: "qualified" });
});

async function account(id: string, kind: string) {
  await accept("account.open", { id, name: id, kind });
}
const invoice = { id: "invoice", debit: "first", credit: "sales", amount: 120 };
const purchase = { id: "supplies", debit: "expense", credit: "supplier", amount: 35,
  proof: { pointer: "documents/receipt", sha256: "a".repeat(64) } };

test("each posting balances and totals track open accounts through partial and full settlement", async () => {
  await account("first", "receivable");
  await account("second", "receivable");
  await account("sales", "general");
  await account("cash", "cash");
  await account("expense", "general");
  await account("supplier", "payable");
  await accept("movement.post", invoice);
  await accept("movement.post", { ...invoice, debit: "second", id: "other", amount: 80 });
  await accept("movement.post", { id: "partial", debit: "cash", credit: "first", amount: 20 });
  await accept("movement.post", { id: "settle", debit: "cash", credit: "second", amount: 80 });
  await accept("purchase.record", purchase);
  await accept("movement.post", { id: "refund", debit: "supplier", credit: "expense", amount: 5 });
  const postings = kernel.space.read().filter(event => event.type === "movement.posted");
  expect(postings).toHaveLength(6);
  const expected = [[120, 0], [200, 0], [180, 0], [100, 0], [100, 35], [100, 30]];
  for (const [i, event] of postings.entries()) {
    const before = rebuild(kernel.space, erp.projections.ledger, { throughSeq: event.seq - 1 });
    const after = rebuild(kernel.space, erp.projections.ledger, { throughSeq: event.seq });
    const { debit, credit, amount } = event.data as typeof invoice;
    expect(after.accounts.get(debit)!.balance - before.accounts.get(debit)!.balance).toBe(amount);
    expect(after.accounts.get(credit)!.balance - before.accounts.get(credit)!.balance).toBe(-amount);
    const balances = [...after.accounts.values()];
    expect(balances.reduce((sum, a) => sum + a.balance, 0)).toBe(0);
    expect(after.receivables).toBe(balances.filter(a => a.kind === "receivable").reduce((sum, a) => sum + a.balance, 0));
    expect([after.receivables, after.payables]).toEqual(expected[i]!);
  }
  expect(rebuild(kernel.space, erp.projections.purchases).get(purchase.id)).toEqual(purchase);
  await refuse("purchase.record", purchase);
  await refuse("movement.post", { ...invoice, id: purchase.id });
  for (const type of ["movement.post", "purchase.record"]) {
    const payout = { id: "payment", debit: "expense", credit: "cash", amount: 10 };
    const input = type === "movement.post" ? payout : { ...payout, proof: purchase.proof };
    expect((await send(type, input)).status).toBe("held");
    expect(rebuild(kernel.space, erp.projections.movements).has(payout.id)).toBe(false);
    expect(rebuild(kernel.space, erp.projections.purchases).has(payout.id)).toBe(false);
  }
});

test("rejects invalid accounts, movements and proof without writing partial events", async () => {
  await refuse("account.open", { id: "first", name: " ", kind: "receivable" });
  await account("first", "receivable");
  await refuse("account.open", { id: "first", name: "duplicate", kind: "general" });
  await refuse("movement.post", invoice);
  await account("sales", "general");
  await account("supplier", "payable");
  await account("expense", "general");
  await refuse("movement.post", { ...invoice, credit: invoice.debit });
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await refuse("movement.post", { ...invoice, amount });
    await refuse("purchase.record", { ...purchase, amount });
  }
  await refuse("movement.post", { ...invoice, debit: "sales", credit: "first" });
  await refuse("movement.post", { ...invoice, debit: "supplier" });
  // Proof is a short reference to a file kept elsewhere, never the file's contents.
  for (const proof of [{ pointer: "", sha256: purchase.proof.sha256 }, { pointer: "receipt", sha256: "invalid" },
    { ...purchase.proof, bytes: "contents" }, { ...purchase.proof, pointer: "data:image/png;base64,AAAA" },
    { ...purchase.proof, pointer: "x".repeat(2049) }, { ...purchase.proof, pointer: "two words" },
    { ...purchase.proof, pointer: "line\nbreak" }]) {
    await refuse("purchase.record", { ...purchase, proof });
  }
  await refuse("purchase.record", { ...purchase, credit: "first" });
});

test("keeps open balances exact at the safe integer limit", async () => {
  await account("first", "receivable");
  await account("second", "receivable");
  await account("sales", "general");
  await account("other", "general");
  await accept("movement.post", { ...invoice, amount: Number.MAX_SAFE_INTEGER });
  await refuse("movement.post", { ...invoice, id: "overflow", amount: 1 });
  await refuse("movement.post", { id: "total-overflow", debit: "second", credit: "other", amount: 1 });
  await accept("movement.post", { id: "transfer", debit: "second", credit: "first", amount: 2 });
  expect(rebuild(kernel.space, erp.projections.ledger).receivables).toBe(Number.MAX_SAFE_INTEGER);
});

const task = { id: "review", definitionOfDone: "Publish review notes" };
const assignment = { id: "first", task: task.id, assignee: owner.id };
const id = { id: assignment.id };

for (const assignee of [owner, agent]) {
  test("records the task, intent and proof for assignee kind " + assignee.kind, async () => {
    // An agent assignee acts for itself, under a delegation from a person.
    const as: Partial<Command> = assignee.kind === "agent" ? { actor: agent, principal: owner.id } : {};
    if (assignee.kind === "agent") await accept("delegation.grant", { agent: agent.id, principal: owner.id,
      cap: ["assignment.confirm", "assignment.start", "assignment.complete"] }, { intent: null });
    await accept("task.create", task);
    await accept("assignment.propose", { ...assignment, assignee: assignee.id });
    await accept("assignment.confirm", id, as);
    await accept("assignment.start", id, as);
    await refuse("assignment.complete", id, as);
    await refuse("assignment.complete", { ...id, proof: " " }, as);
    await accept("assignment.complete", { ...id, proof: "review-notes" }, as);
    expect(rebuild(kernel.space, work.projections.tasks).get(task.id)).toEqual({
      ...task, intent: { id: "goal", v: 1 }, proofs: ["review-notes"],
    });
    expect(rebuild(kernel.space, work.projections.assignments).get(id.id)).toEqual({
      ...assignment, assignee: assignee.id, state: "done", proof: "review-notes",
    });
    await refuse("assignment.cancel", id);
  });
}

test("project tasks share an intent and have valid schedules and distinct checklist steps", async () => {
  const project = { id: "dispatch", title: "Dispatch" };
  await refuse("task.create", { ...task, project: project.id });
  await refuse("project.create", { ...project, id: " " });
  await refuse("project.create", { ...project, title: "" });
  await accept("project.create", project);
  await refuse("project.create", project);
  await accept("intent.set", { id: "other", goal: "Inspect", why: "Maintain", check: "Report", owner: owner.id,
    whatWouldChange: "New evidence" }, { intent: null });
  await refuse("task.create", { ...task, project: project.id }, { intent: { id: "other" } });
  for (const checklist of [[""], ["inspect", "inspect"]]) await refuse("task.create", { ...task, checklist });
  const dueAt = "1970-01-01T00:00:00Z";
  for (const dates of [{ dueAt: "yesterday" }, { plannedStart: "1970-02-30T12:00:00Z" },
    { dueAt, plannedStart: "1970-01-02T00:00:00Z" }]) await refuse("task.create", { ...task, ...dates });
  await refuse("task.schedule", { id: task.id, dueAt });
  await accept("task.create", { ...task, project: project.id, plannedStart: dueAt, dueAt });
  await refuse("task.schedule", { id: task.id, dueAt: "invalid" });
  const view = (name: string, input = {}) => work.queries.get("work." + name)!.run(kernel.space, input, owner, null);
  expect(view("overdue")).toEqual([]);
  expect(view("duesoon")).toMatchObject([{ id: task.id }]);
  await accept("task.schedule", { id: task.id, dueAt: "1970-01-08T00:00:00.001Z" });
  expect(view("duesoon")).toEqual([]);
  const earlier = "1969-12-31T23:59:59Z";
  await refuse("task.schedule", { id: task.id, dueAt: earlier });
  await refuse("task.schedule", { id: task.id, plannedStart: "1970-01-09T00:00:00Z" });
  await accept("task.schedule", { id: task.id, plannedStart: earlier });
  expect(view("project", { id: project.id })).toMatchObject({
    open: [{ plannedStart: earlier, dueAt: "1970-01-08T00:00:00.001Z" }],
  });
  await accept("task.schedule", { id: task.id, dueAt: earlier });
  expect(view("overdue")).toMatchObject([{ id: task.id }]);
  expect(view("project", { id: project.id })).toMatchObject({ open: [{ id: task.id }] });
  await refuse("task.schedule", { id: task.id });
  await refuse("task.schedule", { id: task.id, dueAt: earlier });
  expect(rebuild(kernel.space, work.projections.tasks).get(task.id)).toEqual({
    ...task, project: project.id, plannedStart: earlier, dueAt: earlier, proofs: [], intent: { id: "goal", v: 1 },
  });
  await refuse("task.schedule", { id: task.id, dueAt: earlier, clear: ["dueAt"] });
  await refuse("task.schedule", { id: task.id, clear: ["dueAt"] }, { intent: { id: "other" } });
  await accept("task.schedule", { id: task.id, clear: ["dueAt"] });
  expect(view("overdue")).toEqual([]);
  await accept("task.schedule", { id: task.id, clear: ["plannedStart"] });
  expect(rebuild(kernel.space, work.projections.tasks).get(task.id)).not.toHaveProperty("plannedStart");
  await refuse("task.schedule", { id: task.id, clear: ["dueAt", "plannedStart"] });
});

test("task.move records project membership changes within the task's intent", async () => {
  const move = { id: task.id, project: "first" };
  const other = { intent: { id: "other" } };
  await accept("intent.set", { id: "other", goal: "Inspect", why: "Maintain", check: "Report",
    owner: owner.id, whatWouldChange: "New evidence" }, { intent: null });
  await accept("project.create", { id: "foreign", title: "Other" }, other);
  for (const id of ["first", "second"]) await accept("project.create", { id, title: id });
  await refuse("task.move", move);
  await accept("task.create", task);
  await refuse("task.move", { ...move, project: "missing" });
  await refuse("task.move", { ...move, project: "foreign" });
  await refuse("task.move", { ...move, project: "foreign" }, other);
  await refuse("task.move", move, other);
  for (const project of ["first", "second"]) {
    const input = { ...move, project };
    await accept("task.move", input);
    expect(kernel.space.read().at(-1)).toMatchObject({ type: "task.moved", stream: "task:" + task.id, data: input });
    expect(rebuild(kernel.space, work.projections.tasks).get(task.id)?.project).toBe(project);
  }
  await refuse("task.move", { ...move, project: "second" });
});

for (const status of ["done", "cancelled"]) {
  test("refuses schedule and project edits on a " + status + " task", async () => {
    await accept("project.create", { id: "next", title: "Next" });
    await accept("task.create", task);
    await accept("assignment.propose", assignment);
    if (status === "done") {
      await accept("assignment.confirm", id);
      await accept("assignment.start", id);
      await accept("assignment.complete", { ...id, proof: "notes" });
    } else {
      await accept("assignment.cancel", id);
    }
    await refuse("task.schedule", { id: task.id, dueAt: "1970-01-01T00:00:00Z" });
    await refuse("task.move", { id: task.id, project: "next" });
  });
}

test("only a working assignee ticks steps and their proof freezes checked steps in checklist order", async () => {
  const checklist = ["inspect", "pack", "label"];
  await accept("project.create", { id: "event", title: "Event" });
  await accept("task.create", { ...task, project: "event", checklist, dueAt: "1969-01-01T00:00:00Z" });
  const view = (name: string, input = {}, actor: Command["actor"] = owner) =>
    work.queries.get("work." + name)!.run(kernel.space, input, actor, null);
  const tick = { ...id, step: "label" };
  await refuse("assignment.tick", tick);
  await accept("assignment.propose", assignment);
  await refuse("assignment.tick", tick);
  await accept("assignment.cancel", id);
  expect(view("project", { id: "event" })).toMatchObject({ cancelled: [{ id: task.id }] });
  expect(view("overdue")).toEqual([]);
  const next = { id: "second" };
  await accept("assignment.propose", { ...assignment, ...next });
  await accept("assignment.confirm", next);
  await accept("assignment.start", next);
  await accept("task.create", { ...task, id: "later" });
  await accept("assignment.propose", { ...assignment, task: "later", id: "later" });
  expect(view("mine")).toMatchObject([{ id: task.id }, { id: "later" }]);
  expect(view("mine", {}, agent)).toEqual([]);
  expect(view("project", { id: "event" })).toMatchObject({ inProgress: [{ id: task.id }] });
  await accept("delegation.grant", { agent: agent.id, principal: owner.id, cap: ["assignment.tick"] });
  await refuse("assignment.tick", { ...next, step: "label" }, { actor: agent, principal: owner.id });
  await refuse("assignment.tick", { ...next, step: "other" });
  await accept("assignment.tick", { ...next, step: "label" });
  expect(view("project", { id: "event" })).toMatchObject({ inProgress: [{ stepsDone: 1, steps: 3 }] });
  await refuse("assignment.tick", { ...next, step: "label" });
  await accept("assignment.tick", { ...next, step: "inspect" });
  await accept("assignment.complete", { ...next, proof: "notes" });
  expect(kernel.space.read().slice(-2).map(e => e.data)).toEqual([next.id, task.id].map(id =>
    ({ id, proof: "notes", checked: ["inspect", "label"] })));
  expect(view("mine")).toMatchObject([{ id: "later" }]);
  expect(view("overdue")).toEqual([]);
  expect(view("project", { id: "event" })).toMatchObject({ done: [{ id: task.id, stepsDone: 2, steps: 3 }] });
  await refuse("assignment.tick", { ...next, step: "pack" });
});

test("version one task and proof events still read with their original fields", () => {
  for (const [type, data] of [["task.created", task], ["assignment.completed", { ...id, proof: "notes" }],
    ["task.proved", { id: task.id, proof: "notes" }]] as const) {
    expect(kernel.space.catalog.latest(type, 1, data)).toEqual({ v: 2, data });
  }
});

test("refuses incomplete tasks and invalid assignments", async () => {
  await refuse("task.create", { ...task, definitionOfDone: "  " });
  await refuse("task.create", task, { intent: null });
  await refuse("assignment.propose", assignment);
  await accept("task.create", task);
  await refuse("task.create", task);
  await refuse("assignment.propose", { ...assignment, assignee: "missing" });
  await accept("identity.deactivate", { id: agent.id });
  await refuse("assignment.propose", { ...assignment, assignee: agent.id });
  await refuse("assignment.confirm", id);
  await accept("assignment.propose", assignment);
  await refuse("assignment.propose", assignment);
  await refuse("assignment.start", id);
  await refuse("assignment.complete", { ...id, proof: "early" });
  await accept("assignment.reject", id);
  expect(rebuild(kernel.space, work.projections.assignments).get(id.id)?.state).toBe("rejected");
  await refuse("assignment.confirm", id);
});

for (const steps of [[], ["confirm"], ["confirm", "start"]]) {
  test("cancels an assignment after " + ["propose", ...steps].join(", "), async () => {
    await accept("task.create", task);
    await accept("assignment.propose", assignment);
    for (const step of steps) await accept("assignment." + step, id);
    if (steps.length) await refuse("assignment.reject", id);
    await accept("assignment.cancel", id);
    expect(rebuild(kernel.space, work.projections.assignments).get(id.id)?.state).toBe("cancelled");
    await refuse("assignment.start", id);
    await refuse("assignment.confirm", id);
  });
}

const page = { id: "guide", title: "Review guide", body: "Draft", readRoles: ["owner"] };
const revised = { id: page.id, title: page.title, body: "Published" };
const linked = { id: page.id, target: "notes" };
test("replays revisions, links and permissions as of each event", async () => {
  await refuse("page.create", { ...page, title: " " });
  await refuse("page.revise", revised);
  await refuse("page.link", linked);
  await refuse("page.setpermissions", { id: page.id, readRoles: [] });
  await accept("page.create", page);
  const created = kernel.space.read().at(-1)!.seq;
  await refuse("page.create", page);
  await refuse("page.revise", { ...revised, title: " " });
  await accept("page.revise", revised);
  await refuse("page.link", linked);
  await accept("page.create", { ...page, id: linked.target, readRoles: [] });
  await accept("page.link", linked);
  await refuse("page.link", linked);
  const read = () => readPage(kernel.space, page.id, owner);
  expect(read()?.history).toEqual([
    { title: page.title, body: page.body, version: 1 },
    { title: revised.title, body: revised.body, version: 2 },
  ]);
  // Owners read every page and every link, whatever its read roles.
  expect(read()?.links).toEqual([linked.target]);
  await accept("page.setpermissions", { id: page.id, readRoles: [] });
  expect(read()?.links).toEqual([linked.target]);
  const historical = rebuild(kernel.space, knowledge.projections.pages, { throughSeq: created });
  expect(historical.get(page.id)).toEqual({ history: [{ title: page.title, body: page.body, version: 1 }],
    readRoles: ["owner"], links: [] });
});

test("moves pages without cycles and replays each location", async () => {
  const move = (id: string, parent?: string) => parent === undefined ? { id } : { id, parent };
  await refuse("page.create", { ...page, parent: "missing" });
  await accept("page.create", { ...page, id: "root" });
  await accept("page.create", { ...page, id: "child", parent: "root" });
  await accept("page.create", { ...page, id: "leaf", parent: "child" });
  const before = kernel.space.head();
  for (const input of [move("missing"), move("root", "missing"), move("root", "root"),
    move("child", "root"), move("root", "leaf")]) await refuse("page.move", input);
  await accept("page.move", move("child"));
  expect(readPage(kernel.space, "child", owner)?.parent).toBeUndefined();
  expect(rebuild(kernel.space, knowledge.projections.pages, { throughSeq: before }).get("child")?.parent).toBe("root");
  await accept("page.move", move("child", "root"));
  expect(readPage(kernel.space, "child", owner)?.parent).toBe("root");
});

test("copies one readable template revision and filters references to it", async () => {
  const actor = { kind: "person", id: "reader" } as const;
  await accept("identity.register", actor);
  await accept("role.set", { id: "staff", permits: ["page.read", "page.fromtemplate", "delegation.grant"] });
  await accept("identity.assign", { id: actor.id, roles: ["staff"] });
  await accept("page.create", { ...page, readRoles: ["staff"] });
  await accept("page.revise", revised);
  const copy = { id: "copy", template: page.id, readRoles: ["staff"], parent: page.id };
  await refuse("page.fromtemplate", { ...copy, template: "missing" }, { actor });
  await refuse("page.fromtemplate", { ...copy, id: " " }, { actor });
  await refuse("page.fromtemplate", { ...copy, parent: "missing" }, { actor });
  await accept("delegation.grant", { agent: agent.id, principal: actor.id, cap: ["page.fromtemplate"] }, { actor });
  await refuse("page.fromtemplate", copy, { actor: agent, principal: actor.id });
  await accept("page.fromtemplate", copy, { actor });
  await refuse("page.fromtemplate", copy, { actor });
  await accept("page.revise", { ...revised, body: "Later" });
  const read = () => readPage(kernel.space, copy.id, actor);
  expect(read()).toMatchObject({ template: { id: page.id, version: 2 }, parent: page.id,
    history: [{ title: revised.title, body: revised.body, version: 1 }] });
  await accept("page.setpermissions", { id: page.id, readRoles: [] });
  expect(read()).not.toHaveProperty("template");
  expect(read()).not.toHaveProperty("parent");
  await refuse("page.fromtemplate", { ...copy, id: "another" }, { actor });
  const browse = (input: object) => knowledge.queries.get("page.browse")!.run(kernel.space, { ...input }, actor, null);
  expect(browse({})).toEqual([{ id: copy.id, title: revised.title }]);
  expect(browse({ parent: page.id })).toEqual([]);
});

test("placing pages reveals nothing about pages the caller cannot read", async () => {
  const actor = { kind: "person", id: "placer" } as const;
  await accept("identity.register", actor);
  await accept("role.set", { id: "staff", permits: ["page.read", "page.create", "page.move", "page.fromtemplate"] });
  await accept("identity.assign", { id: actor.id, roles: ["staff"] });
  await accept("page.create", { ...page, id: "shared", readRoles: ["staff"] });
  await accept("page.create", { ...page, id: "hidden", readRoles: ["owner"] });
  await accept("page.create", { ...page, id: "inner", readRoles: ["owner"], parent: "hidden" });
  const refusal = async (type: string, input: object) => {
    const before = kernel.space.read().length;
    const result = await send(type, input, { actor });
    expect(kernel.space.read()).toHaveLength(before);
    return result.status === "refused" ? result.message : "accepted";
  };
  const answers = [
    await refusal("page.move", { id: "hidden", parent: "shared" }),
    await refusal("page.move", { id: "shared", parent: "hidden" }),
    await refusal("page.move", { id: "shared", parent: "missing" }),
    await refusal("page.move", { id: "missing" }),
    await refusal("page.create", { ...page, id: "under-hidden", readRoles: ["staff"], parent: "hidden" }),
    await refusal("page.fromtemplate", { id: "copy", template: "shared", readRoles: ["staff"], parent: "hidden" }),
  ];
  // A hidden page answers exactly like a missing one, and no event is written.
  expect(new Set(answers)).toEqual(new Set(["Cannot place the page there."]));
  // A loop among readable pages gets the same answer as everything else.
  await accept("page.create", { ...page, id: "child", readRoles: ["staff"], parent: "shared" }, { actor });
  expect(await refusal("page.move", { id: "shared", parent: "child" })).toBe("Cannot place the page there.");
});

test("search scores distinct terms and breaks ties by page id", async () => {
  const body = "reset " + "x".repeat(200);
  for (const id of ["z", "a"]) await accept("page.create", { ...page, id, title: "Reset Guide", body });
  const hits = knowledge.queries.get("page.search")!.run(kernel.space, { query: "guide RESET reset" }, owner, null);
  expect(hits).toEqual(["a", "z"].map(id => ({ id, title: "Reset Guide", score: 5, snippet: body.slice(0, 160) })));
});

test("reads use current roles, identity and delegation", async () => {
  const person = { kind: "person", id: "reader" } as const;
  await accept("role.set", { id: "reviewer", permits: ["page.read"] });
  await accept("identity.register", { ...person });
  await accept("page.create", { ...page, readRoles: ["reviewer"] });
  const read = () => readPage(kernel.space, page.id, person);
  expect(read()).toBeUndefined();
  await accept("identity.assign", { id: person.id, roles: ["reviewer"] });
  expect(read()?.history).toHaveLength(1);
  expect(readPage(kernel.space, page.id, person, owner.id)).toBeUndefined();
  expect(readPage(kernel.space, page.id, { ...agent, id: person.id })).toBeUndefined();
  await accept("role.set", { id: "reviewer", permits: ["page.read", "delegation.grant"] });
  const delegated = () => readPage(kernel.space, page.id, agent, person.id);
  expect(delegated()).toBeUndefined();
  await accept("delegation.grant", { agent: agent.id, principal: person.id, cap: ["page.read"] }, { actor: person });
  expect(delegated()?.history).toEqual(read()?.history);
  await accept("identity.assign", { id: person.id, roles: [] });
  expect(read()).toBeUndefined();
  expect(delegated()).toBeUndefined();
  await accept("identity.assign", { id: person.id, roles: ["reviewer"] });
  await accept("role.set", { id: "reviewer", permits: [] });
  expect(read()).toBeUndefined();
  await accept("role.set", { id: "reviewer", permits: ["page.read"] });
  await accept("identity.deactivate", { id: person.id });
  expect(read()).toBeUndefined();
  expect(delegated()).toBeUndefined();
});

test("only the assignee can confirm, reject, start or complete an assignment", async () => {
  const alice = { kind: "person", id: "alice" } as const;
  const bob = { kind: "person", id: "bob" } as const;
  await accept("role.set", { id: "staff", permits: ["assignment.confirm", "assignment.reject", "assignment.start",
    "assignment.complete", "assignment.cancel"] }, { intent: null });
  for (const person of [alice, bob]) {
    await accept("identity.register", { id: person.id, kind: "person" }, { intent: null });
    await accept("identity.assign", { id: person.id, roles: ["staff"] }, { intent: null });
  }
  await accept("task.create", task);
  await accept("assignment.propose", { ...assignment, assignee: alice.id });
  await refuse("assignment.confirm", id, { actor: bob });
  await refuse("assignment.reject", id, { actor: bob });
  await accept("assignment.confirm", id, { actor: alice });
  await refuse("assignment.start", id, { actor: bob });
  await accept("assignment.start", id, { actor: alice });
  await refuse("assignment.complete", { ...id, proof: "notes" }, { actor: bob });
  await refuse("assignment.complete", { ...id, proof: "notes" }, { actor: owner });
  // Cancelling is a management action, open to anyone whose roles permit it.
  await accept("assignment.cancel", id, { actor: bob });
});

test("impossible payouts are refused before the gate writes a hold", async () => {
  await account("cash", "cash");
  await account("reserve", "cash");
  await account("expense", "general");
  const payout = { id: "out", debit: "expense", credit: "cash", amount: 1 };
  await refuse("movement.post", { ...payout, amount: -1 });
  await refuse("movement.post", { ...payout, debit: "unknown" });
  await refuse("movement.post", { ...payout, debit: "cash" });
  await refuse("purchase.record", { ...payout, proof: { pointer: "receipt", sha256: "" } });
});

test("money out of any cash account waits for approval, even into another cash account", async () => {
  await account("cash", "cash");
  await account("reserve", "cash");
  await account("income", "general");
  await accept("movement.post", { id: "in", debit: "cash", credit: "income", amount: 5 });
  // An account's kind is chosen by whoever opens it, so a "cash" account can be a supplier's account.
  expect((await send("movement.post", { id: "move", debit: "reserve", credit: "cash", amount: 3 })).status).toBe("held");
});
