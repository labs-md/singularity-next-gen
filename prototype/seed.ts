import { mkdirSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { runPopulation, type Context } from "../packages/sim";
import { operations } from "../packages/interface";
import { openKernel } from "../packages/kernel";
import world from "../examples/event-services/world";
import { submit, day } from "../examples/event-services/actors";
import { setupDesk } from "../examples/event-services/contact";

const directory = ".scratch/app-feel";
const file = join(directory, "PROTOTYPE-space.db");
const end = new Date("2027-01-31T09:30:00Z");
const id = "garden-social";
const customer = "Willow Garden Club";
const job = "collection-prep";
const conversation = "collection-desk";
const guide = "Collection guide";
const answer = "Collect equipment at the side entrance.";
type Step = [number, string, (ctx: Context) => Promise<unknown>];
// Minutes before the snapshot. Use the real actors and the desk's signed mandate.
const steps: Step[] = [
  [25, "owner", async ctx => {
    await setupDesk(ctx, conversation, customer, { [guide]: answer });
    await submit(ctx, "delegation.grant", { agent: "inbox", principal: "owner",
      cap: ["contact.receive", "inquiry.receive", "inquiry.reschedule", "conversation.record"] });
    await submit(ctx, "task.create", { id: job, definitionOfDone: "Pack the lighting kit for collection",
      plannedStart: "2027-01-31T10:00:00Z", dueAt: "2027-01-31T11:00:00Z",
      checklist: ["Test lamps and power leads", "Pack stands and floor tape"] }, "capacity");
    await submit(ctx, "assignment.propose", { id: job, task: job, assignee: "crew" }, "capacity");
  }],
  [40, "inbox", ctx => submit(ctx, "inquiry.receive", { id, customer, unit: "light-kit",
    date: "2027-02-14", text: "Could we get a lighting kit quote for the garden social?" }, "reply")],
  [35, "steward", async ctx => {
    await submit(ctx, "quote.prepare", { id }, "reply");
    await submit(ctx, "quote.send", { id }, "reply", { expects: { ["inquiry:" + id]: 1 }, status: "held" });
  }],
];
function inbound(message: string, text: string) {
  return (ctx: Context) => submit(ctx, "contact.receive", { id: conversation, customer, channel: "mail", message, text }, "reply");
}
steps.push([18, "inbox", inbound("first", "Where can we collect the lighting kit?")],
  [17, "contact-worker", ctx => submit(ctx, "contact.reply", { id: conversation, message: "first",
    asked: false, kind: "answer", text: answer, sources: [{ id: guide, version: 1 }] }, "reply")],
  [11, "inbox", inbound("second", "One of our own lamps flickers. Can you repair it too?")],
  [10, "contact-worker", async ctx => {
    const turn = { id: conversation, message: "second", asked: false };
    await submit(ctx, "contact.reply", { ...turn, kind: "handover", text: "A person from the rental desk will follow up." }, "reply");
    await submit(ctx, "contact.escalate", { ...turn, reason: "no_answer" }, "reply");
  }]);

export async function snapshot() {
  mkdirSync(directory, { recursive: true });
  if (!existsSync(file)) {
    console.log("Simulating 30 days of Lantern Rental, seed 13…");
    const actors = world.actors.flat().map(actor => ({ ...actor, async start(ctx: Context) {
      await actor.start?.(ctx);
      for (const [minutes, name, run] of steps) if (actor.name === name)
        ctx.after(30 * day - minutes * 60000, async ctx => { await run(ctx); });
    } }));
    const staged = file + "." + process.pid;
    const { report } = await runPopulation({ ...world, actors, calendar: { start: "2027-01-01T09:30:00Z" } }, 30, 13, { saveTo: staged });
    if (!report.passed) throw Error(JSON.stringify(report.checks.filter(c => c.findings.length)));
    renameSync(staged, file);
  }
  const kernel = openKernel(file, world.userspace, { clock: () => end });
  const api = operations(kernel);
  async function read<T>(operation: string, input = {}) {
    const result = await api.call(operation, input, { actor: { id: "owner", kind: "person" }, principal: null });
    if (!result || typeof result !== "object" || !("value" in result)) throw Error(operation + ": " + JSON.stringify(result));
    return result.value as T;
  }
  try {
    const held = (await read<{command:{input:{id:string},type:string,actor:{id:string}}}[]>("gate.held"))
      .find(row => row.command.type === "quote.send" && row.command.input.id === id)!;
    const requests = await read<Record<string,{customer:string,unit:string,date:string,amount:number,text:string}>>("rental.requests");
    const assignments = await read<Record<string,{task:string,assignee:string}>>("work.assignments");
    const tasks = await read<Record<string,{definitionOfDone:string,checklist:string[],plannedStart:string,dueAt:string}>>("work.tasks");
    const queued = (await read<{id:string,state:string}[]>("contact.queue")).find(row => row.state === "with_person" && row.id === conversation)!;
    const thread = await read<{customer:string,messages:{direction:string,customerData?:{text:string},text?:string,sources?:{id:string,version:number}[]}[],escalations:string[]}>("contact.conversation", {id:queued.id});
    const ref = thread.messages.flatMap(message => message.sources ?? [])[0]!;
    const page = await read<{history:{version:number,title:string,body:string}[]}>("page.read", {id:ref.id});
    return { quote: requests[held.command.input.id]!, preparer: held.command.actor.id,
      task: tasks[assignments[job]!.task]!, crew: assignments[job]!.assignee,
      thread, source: page.history.find(r => r.version === ref.version)! };
  } finally { kernel.space.close(); }
}
