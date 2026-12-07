import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel, type Actor } from "./index";

test("credentials follow the holder, delegation, expiry and revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sng-credentials-"));
  let time = 0;
  const kernel = openKernel(join(dir, "test.db"), [], { clock: () => new Date(time) });
  const owner = { kind: "person", id: "owner" } as const;
  const member = { kind: "person", id: "member" } as const;
  const helper = { kind: "connector", id: "helper" } as const;
  const run = (type: string, input: object, actor: Actor = owner, principal: string | null = null) =>
    kernel.intake({ type, input, id: crypto.randomUUID(), intent: null, expects: {}, actor, principal });
  try {
    kernel.bootstrap(owner.id);
    for (const actor of [member, helper]) await run("identity.register", actor);
    const permits = ["credential.issue", "credential.revoke"];
    await run("role.set", { id: "member", permits: [...permits, "delegation.grant", "delegation.revoke"] });
    await run("identity.assign", { id: member.id, roles: ["member"] });
    const delegated = { agent: helper.id, principal: member.id };
    const issue = { id: "delegated", identity: helper.id, principal: member.id };
    expect((await run("credential.issue", issue, member)).status).toBe("refused");
    await run("delegation.grant", { ...delegated, cap: permits }, member);
    expect((await run("credential.issue", issue, helper, member.id)).status).toBe("refused");
    expect((await run("credential.issue", issue)).status).toBe("refused");
    const result = await run("credential.issue", issue, member);
    if (result.status !== "accepted" || !result.token) throw new Error("Expected delegate token");
    expect(kernel.authenticate(result.token)).toEqual({ actor: helper, principal: member.id });
    await run("delegation.revoke", delegated, member);
    expect(kernel.authenticate(result.token)).toBeNull();
    // Granting the delegation again does not bring the old token back.
    await run("delegation.grant", { ...delegated, cap: permits }, member);
    expect(kernel.authenticate(result.token)).toBeNull();
    // Someone else cannot revoke it; the person who issued it can, even after the delegation changed.
    await run("identity.register", { id: "other", kind: "person" });
    await run("identity.assign", { id: "other", roles: ["member"] });
    expect((await run("credential.revoke", { id: issue.id }, { kind: "person", id: "other" })).status).toBe("refused");
    expect((await run("credential.revoke", { id: issue.id }, member)).status).toBe("accepted");
    // A fresh token under the new delegation stops working when its principal is deactivated.
    const again = await run("credential.issue", { ...issue, id: "delegated-again" }, member);
    if (again.status !== "accepted" || !again.token) throw new Error("Expected a new delegate token");
    expect(kernel.authenticate(again.token)).toEqual({ actor: helper, principal: member.id });

    const self = { id: "self", identity: member.id, expiresAt: new Date(1000).toISOString() };
    expect((await run("credential.issue", self)).status).toBe("refused");
    const person = await run("credential.issue", self, member);
    if (person.status !== "accepted" || !person.token) throw new Error("Expected person token");
    expect(kernel.authenticate(person.token)).toEqual({ actor: member, principal: null });
    expect((await run("credential.issue", self, member)).status).toBe("refused");
    time = 1000;
    expect(kernel.authenticate(person.token)).toBeNull();
    const { token: unused, ...rest } = person;
    expect(JSON.stringify(rest)).not.toContain(unused);
    expect((await run("credential.revoke", { id: self.id }, member)).status).toBe("accepted");
    await run("identity.deactivate", { id: member.id });
    expect(kernel.authenticate(again.token)).toBeNull();
  } finally {
    kernel.space.close();
    rmSync(dir, { recursive: true });
  }
});

test("a credential's secret never reaches the space files, and a retry does not return it", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sng-secret-"));
  const kernel = openKernel(join(dir, "test.db"), []);
  try {
    kernel.bootstrap("owner");
    const issue = { id: "issue-1", type: "credential.issue", input: { id: "mine", identity: "owner" },
      actor: { kind: "person", id: "owner" } as const, principal: null, intent: null, expects: {} };
    const first = await kernel.intake(issue);
    if (first.status !== "accepted" || !first.token) throw new Error("Expected a token");
    const secret = Buffer.from(first.token.split(".")[1]!);
    const retry = await kernel.intake(issue);
    expect(retry).toMatchObject({ status: "accepted" });
    expect(JSON.stringify(retry)).not.toContain(first.token);
    // Scan while the database is open, when the write-ahead log still holds recent pages, and after closing.
    const scan = () => { for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file)).includes(secret)).toBe(false); };
    scan();
    kernel.space.close();
    scan();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
