import { expect, test } from "bun:test";

import { createDriver, SpaceContext } from "./index";
import { openFixture } from "./tests/fixture";


test("boot, recall and live push use the caller's current authority", async () => {
  const { api, source, fixture, command, intent } = await openFixture();
  const context = new SpaceContext(source.kernel);
  const principal = "reader";
  const who = { id: "worker", principal };
  const caller = { actor: { id: who.id, kind: "agent" as const }, principal };
  const reader = { actor: { id: principal, kind: "person" as const }, principal: null };
  const cap = ["context.boot", "context.recall", "intent.read", "page.read"];
  try {
    await command("role.set", { id: "shared", permits: [...cap, "delegation.grant"] });
    await fixture.putIdentity(principal, { kind: "person", active: true, roles: ["shared"] });
    await fixture.putIdentity(who.id, { kind: "agent", active: true, roles: [] });
    await command("delegation.grant", { agent: who.id, principal, cap }, reader);
    const boot = await api.call("context.boot", { task: "Review" }, caller);
    expect(boot).toMatchObject({ value: { who: who.id, principal, entries: [{ type: "intent",
      item: { title: intent.goal, body: intent.why, source: "intent:test", version: "1" } }] } });
    for (const role of ["shared", "private"]) await command("page.create", { id: role, readRoles: [role], title: "Notes", body: role });
    const recall = () => api.call("context.recall", { query: "Notes" }, caller);
    expect(await recall()).toMatchObject({ value: [{ id: "page:shared", version: "1" }] });
    await command("page.move", { id: "shared", parent: "private" });
    expect(await recall()).toMatchObject({ value: [{ id: "page:shared", version: "2" }] });
    await command("page.fromtemplate", { id: "copy", template: "private", readRoles: ["private"] });
    expect([...source.items()].find(item => item.id === "page:copy")?.version).toBe("2");
    const driver = createDriver(context);
    const cards: string[] = [];
    driver.push({ who, types: ["intent.changed", "page.revised"] }, card => { cards.push(card.item.title); });
    await command("intent.change", { ...intent, goal: "Review notes" });
    await command("delegation.grant", { agent: who.id, principal, cap: cap.filter(type => type !== "page.read") }, reader);
    await command("page.revise", { id: "shared", title: "New notes", body: "More" });
    await context.flush();
    expect(cards).toEqual(["Review notes"]);
    expect(await recall()).toMatchObject({ value: [{ id: "intent:test", version: "2" }] });
    expect(await api.call("context.boot", { principal: "owner" }, caller)).toMatchObject({ code: "invalid_input" });
  } finally { context.close(); await fixture.close!(); }
});
