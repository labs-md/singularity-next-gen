import { expect, test } from "bun:test";
import { createDriver, SpaceContext } from "./index";
import { openFixture } from "./tests/fixture";

test("tasks and their proof require work.tasks", async () => {
  const { source, fixture, command } = await openFixture();
  try {
    const driver = createDriver(new SpaceContext(source.kernel));
    const who = { id: "reader" };
    await fixture.putIdentity(who.id, { kind: "person", active: true, roles: ["work.tasks"] });
    await command("task.create", { id: "review", definitionOfDone: "Inspect evidence" });
    await command("assignment.propose", { id: "check", task: "review", assignee: "owner" });
    for (const step of ["confirm", "start"]) await command("assignment." + step, { id: "check" });
    await command("assignment.complete", { id: "check", proof: "Verified" });
    expect(await driver.recall(who, "verified")).toMatchObject([{ id: "task:review", body: "Inspect evidence\nVerified" }]);
    await command("identity.assign", { id: who.id, roles: [] });
    expect(await driver.recall(who, "verified review")).toEqual([]);
  } finally { await fixture.close!(); }
});

test("page pointers require the page scheme and current stream version", async () => {
  const { source, fixture, command } = await openFixture();
  try {
    const resolve = async () => ({ text: "Contents" });
    await fixture.setResolver("page", resolve);
    await fixture.setResolver("other", resolve);
    const driver = createDriver(source);
    const pointer = (scheme: string, version: string) =>
      driver.resolve({ id: "owner" }, { itemId: "page:guide", scheme, version });
    await command("page.create", { id: "guide", title: "Guide", body: "Contents", readRoles: [] });
    await pointer("page", "1");
    await command("page.setpermissions", { id: "guide", readRoles: ["reader"] });
    await expect(pointer("page", "1")).rejects.toThrow("Pointer unavailable");
    await expect(pointer("other", "2")).rejects.toThrow("Pointer unavailable");
    expect(await pointer("page", "2")).toMatchObject({ version: "2", text: "Contents" });
  } finally { await fixture.close!(); }
});

test("retiring an intent removes it from the next boot", async () => {
  const { source, fixture, command, intent } = await openFixture();
  try {
    const boot = () => createDriver(source).boot({ id: "owner" }, null);
    expect((await boot()).entries).toMatchObject([{ item: { id: "intent:test" } }]);
    await command("intent.retire", { id: intent.id });
    expect((await boot()).entries).toEqual([]);
  } finally { await fixture.close!(); }
});
