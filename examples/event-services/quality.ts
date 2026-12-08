import { openKernel, type Actor, isObject } from "@singularity/kernel";
import { operations } from "../../packages/interface";
import { contactGrader, graderActor, graderCap } from "../../packages/server/contact-grader";
import { personKey } from "../../packages/sim/keys";
import space from "./space";

const root: Actor = { id: "owner", kind: "person" };
const inbox: Actor = { id: "mail", kind: "connector" };
const worker: Actor = { id: "desk-worker", kind: "agent" };
const policy = { seat: "desk", task: "contact.reply", role: "owner", playbook: "collection", quietMs: 100,
  sampleShare: 1 };
const truth = "Collection costs 20 minor units.";
const fixtures = import.meta.dir + "/quality-recordings";

export async function qualityRun(degrades: boolean) {
  const kernel = openKernel(":memory:", space.modules, { clock: () => new Date(0) });
  try {
    kernel.bootstrap(root.id);
    async function send(type: string, input: unknown, actor = root) {
      const result = await kernel.intake({ id: crypto.randomUUID(), type, input, actor,
        principal: actor.kind === "person" ? null : root.id, intent: { id: "help" }, expects: {} });
      if (result.status !== "accepted") throw new Error(type + " " + JSON.stringify(result));
    }
    await send("intent.set", { id: "help", goal: "Answer customers", why: "Help", check: "Review replies",
      owner: root.id, whatWouldChange: "New topics" });
    for (const actor of [worker, inbox, graderActor]) await send("identity.register", actor);
    for (const [agent, cap] of [[worker.id, ["contact.reply", "contact.resolve", "contact.escalate", "page.read"]],
      [inbox.id, ["contact.receive"]], [graderActor.id, graderCap]]) {
      await send("delegation.grant", { agent, principal: root.id, cap });
    }
    const key = personKey(4, root.id);
    await send("identity.registerkey", key.registration);
    await send("seat.create", { id: policy.seat, holder: worker.id, area: "support", budget: 20, intents: ["help"],
      activation: "report", uncovered: "refuse", tasks: [{ type: policy.task, mode: "shadow" }] });
    await send("seat.activate", { id: policy.seat, task: policy.task,
      report: { address: "evaluation:desk", sha256: "a".repeat(64) } });
    const mandate = { id: "help-desk", seat: policy.seat, version: 1, intents: ["help"],
      expiresAt: "2027-02-01T00:00:00.000Z", grants: [{ type: policy.task, conditions: [], count: 20 }] };
    await send("mandate.grant", { mandate, ...key.mandate(kernel.space.id, mandate) });
    await send("page.create", { id: "collection", title: "Collection", body: truth, readRoles: [] });
    await send("contact.configure", policy);
    await send("party.create", { id: "visitor", name: "Visitor", kind: "person" });
    const api = operations(kernel);
    const errors: unknown[] = [];
    const service = contactGrader(kernel, api, fixtures, [], error => errors.push(error));
    async function report() {
      const r = await api.call("contact.report", {}, { actor: root, principal: null });
      if (!isObject(r) || !isObject(r.value)) throw new Error("Missing report");
      return r.value.quality as { graded: number; bad: number; held: boolean }[];
    }
    async function visit(id: string, wrong = false) {
      await send("conversation.open", { id, party: "visitor" });
      const message = id + "-in";
      await send("contact.receive", { id, message, channel: "mail", customer: "visitor",
        text: "How much is collection?" }, inbox);
      if ((await report())[0].held) {
        await send("contact.escalate", { id, message, asked: false, reason: "quality_hold" }, worker);
      } else {
        const text = wrong ? "Collection costs 200 minor units." : truth;
        await send("contact.reply", { id, message, asked: false, kind: "answer", text,
          sources: [{ id: "collection", version: 1 }] }, worker);
        await send("contact.resolve", { id }, worker);
      }
      await service.tick();
      const failures = errors.filter(e => typeof e !== "string" || !e.includes("Model recording is disabled."));
      if (failures.length) throw new Error(JSON.stringify(failures, (_k, v) => v instanceof Error ? v.message : v));
    }
    await visit("first");
    await visit("second", degrades);
    if (degrades) await visit("third-bad", true);
    await visit("third");
    const [beforeLift] = await report();
    if (beforeLift.held) await send("contact.sethold", { seat: policy.seat, task: policy.task, held: false });
    const heldAfter = (await report())[0].held;
    let afterRecovery, afterRelapse;
    if (degrades) {
      await visit("recovered-1");
      await visit("recovered-2");
      [afterRecovery] = await report();
      await visit("relapse-1", true);
      await visit("relapse-2", true);
      [afterRelapse] = await report();
    }
    const events = kernel.space.readLatest();
    return { beforeLift, heldAfter, afterRecovery, afterRelapse,
      ownerTasks: events.filter(e => e.type === "task.routed" && e.stream.startsWith("task:quality-")).length,
      handovers: events.filter(e => e.type === "contact.escalated").map(e => (e.data as { reason: string }).reason),
      grades: events.filter(e => e.type === "contact.graded").length };
  } finally { kernel.space.close(); }
}
if (import.meta.main) {
  for (const degrades of [true, false]) console.log(JSON.stringify({ degrades, ...await qualityRun(degrades) }));
}
