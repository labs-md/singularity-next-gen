import { actor, scenario } from "../index";
import base from "./world";

// An actor that keeps calling after its run closed, ignoring every refusal.
export default { ...base, actors: [actor("owner")], observations: [], stepLimits: { realMs: 100 } };

export const scenarios = [scenario("runaway", { world: "test", seed: 1, steps: [{ actor: "owner", run(ctx) {
  void (async () => { for (;;) { try { await ctx.call("gate.held", {}); } catch { /* keep going */ } } })();
} }] })];
