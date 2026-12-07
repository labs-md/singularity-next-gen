import { expect, test } from "bun:test";
import { operations } from "../interface";
import { openFixture } from "./tests/fixture";

test("a bound host records claims only under its intent; an unbound interface lets the claim name its intent", async () => {
  const { source, api, command, fixture, intent } = await openFixture();
  try {
    const principal = "reader";
    const caller = { actor: { id: "worker", kind: "agent" as const }, principal };
    await fixture.putIdentity(principal, { kind: "person", active: true, roles: ["claims"] });
    await fixture.putIdentity("worker", { kind: "agent", active: true, roles: [] });
    await fixture.setDelegation("worker", principal, ["claims"]);
    await command("intent.set", { ...intent, id: "other" });
    const bound = operations(source.kernel, ({ actor, principal: person }) =>
      actor.id === "worker" && person === principal ? intent.id : undefined);
    const args = { id: "observation", intent: { id: "other" }, expects: {}, input: { title: "Note", body: "Observed" } };
    expect(await bound.call("claim.record", args, caller)).toMatchObject({ status: "refused" });
    expect(source.kernel.space.eventsOfCommand(args.id)).toEqual([]);
    expect(await bound.call("claim.record", { ...args, intent: { id: intent.id } }, caller))
      .toMatchObject({ events: [{ type: "claim.recorded", intent: { id: intent.id } }] });
    // Through the plain interface, the claim names its intent and intake checks it like any command.
    expect(await api.call("claim.record", { ...args, id: "unbound" }, caller))
      .toMatchObject({ events: [{ type: "claim.recorded", intent: { id: "other" } }] });
    expect(await api.call("claim.record", { ...args, id: "retired", intent: { id: "missing" } }, caller))
      .toMatchObject({ status: "refused" });
  } finally { await fixture.close!(); }
});
