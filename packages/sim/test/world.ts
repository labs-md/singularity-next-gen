import { defineModule, isObject, type Command } from "@singularity/kernel";
import { actor, population, refused, scenario, world } from "../index";

const signal = defineModule({
  name: "signal",
  events: { "signal.sent": { v: 1, schema: { type: "json" } } },
  projections: {},
  commands: { "signal.send": {
    schema: { type: "object", properties: { text: { type: "string" }, values: { type: "json" } } },
    border: true, decide: (_, cmd) => ({ events: [{ type: "signal.sent", v: 1, stream: "signal", data: cmd.input }] }),
  } },
});

export default world({
  name: "test", calendar: { start: "2027-01-01" }, userspace: [signal], people: { owner: "owner" },
  borders: ["signal.send"],
  observations: [{ operation: "gate.held", input: {} }],
  actors: [actor("owner"), population("probe", { count: 2, interval: 5, kind: "connector", principal: "owner",
    async start(ctx) { await ctx.call("gate.held", {}); } })],
});

export const scenarios = [scenario("send", {
  world: "test", seed: 7,
  steps: [
    { actor: "owner", async run(ctx) {
      await ctx.command("intent.set", { id: "goal", owner: "owner", goal: "Send a signal",
        why: "Test delivery", check: "Read the log", whatWouldChange: "Delivery fails" });
      await ctx.command("identity.registerkey", ctx.key!.registration);
      await ctx.command("signal.send", { text: "Ready", values: { sample: ctx.random.draw() } }, { intent: "goal" });
    } },
    { actor: "owner", after: 10, async run(ctx) {
      const result = await ctx.call("gate.held", {});
      if (!isObject(result) || !Array.isArray(result.value) || result.value.length !== 1) throw new Error("Expected one held signal");
      const held: { command: Command; spaceId: string } = result.value[0];
      await ctx.command("gate.approve", ctx.key!.proof(held.spaceId, held.command), { intent: "goal" });
    } },
  ],
  expect: [refused("gate.held", "actor_unknown"), { name: "signal-delivered", inspect(lines) {
    return lines.some(l => l.kind === "event" && l.event.type === "signal.sent") ? [] : ["Missing signal"];
  } }],
})];
