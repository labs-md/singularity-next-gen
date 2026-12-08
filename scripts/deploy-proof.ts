import assert from "node:assert/strict";
import { join } from "node:path";
import { runtime } from "../packages/interface/runtime";

const [root, phase] = Bun.argv.slice(2);
const log = Bun.file(join(root, "service.log"));
const url = new URL((await log.text()).split("\n")[0].replace("Listening on ", ""));
const { token } = await Bun.file(join(root, "session")).json();
assert.equal(typeof token, "string");
const post = (name: string, args: object, credential?: string) => fetch(new URL(name, url), {
  method: "POST", headers: credential ? { Authorization: "Bearer " + credential } : {}, body: JSON.stringify(args),
});
async function call(name: string, args: object = {}) {
  const response = await post(name, args, token);
  assert.equal(response.status, 200);
  return response.json();
}
const health = await fetch(new URL("health", url));
assert.equal(health.status, 204);
assert.equal(await health.text(), "");
assert.equal((await post("kernel.events", {})).status, 401);
assert.equal((await post("kernel.events", {}, token + "x")).status, 401);
assert.deepEqual(await call("kernel.verifyLog"), { value: { ok: true } });
const baseline = Bun.file(join(root, "events.json"));
if (phase === "backup") {
  for (const [name, input] of [
    ["intent.set", { id: "goal", goal: "Check service", why: "Test restore", check: "Read log", whatWouldChange: "Missing events", owner: "owner" }],
    ["currency.set", { currency: "GTQ" }],
    ["account.open", { id: "cash", kind: "cash", name: "Cash" }],
    ["account.open", { id: "expense", kind: "general", name: "Expense" }],
    ["movement.post", { id: "payment", credit: "cash", debit: "expense", amount: 1 }],
  ] as const) {
    const id = "check-" + ("id" in input ? input.id : name);
    const result = await call(name, { id, intent: name === "intent.set" ? null : { id: "goal" }, expects: {}, input });
    assert.equal(result.status, name === "movement.post" ? "held" : "accepted");
  }
  const events = (await call("kernel.events")).value;
  const notification = JSON.stringify({ type: "gate.held", seq: events.at(-1).seq });
  for (let i = 0; !(await log.text()).includes(notification); i++) {
    assert.ok(i < 500, "Subscription delivery timed out");
    await Bun.sleep(20);
  }
  await Bun.write(baseline, JSON.stringify(events));
  // Hold a real, uncommitted kernel write across the entire backup.
  const app = runtime();
  try {
    app.kernel.space.transaction(() => {
      const result = app.kernel.intake({ type: "identity.register", id: "during-backup", intent: null, expects: {},
        actor: { kind: "person", id: "owner" }, principal: null, input: { id: "new-reader", kind: "person" } });
      assert.ok(!(result instanceof Promise) && result.status === "accepted");
      const backup = Bun.spawnSync([process.execPath, join(root, "app/service.js"), "backup", join(root, "data"), join(root, "copy")]);
      assert.equal(backup.exitCode, 0, backup.stderr.toString());
    });
  } finally { app.close(); }
  assert.equal((await call("kernel.events")).value.at(-1).command, "during-backup");
} else {
  assert.deepEqual((await call("kernel.events")).value, await baseline.json());
}
