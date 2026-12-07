import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";

test("a live context cursor starts at the head and resumes after reopening the space", () => {
  const dir = mkdtempSync(join(tmpdir(), "context-cursor-"));
  const open = () => openKernel(join(dir, "space.db"), []);
  let kernel = open();
  try {
    kernel.bootstrap("owner");
    const types = ["identity.registered"];
    const cursor = kernel.space.subscribe("context", types, true);
    expect(cursor.next()).toBeUndefined();
    kernel.intake({ id: "register", type: "identity.register", actor: { id: "owner", kind: "person" },
      principal: null, expects: {}, intent: null, input: { id: "worker", kind: "agent" } });
    kernel.space.close();
    kernel = open();
    const resumed = kernel.space.subscribe("context", types, true);
    expect(resumed.next()?.stream).toBe("identity:worker");
    resumed.acknowledge(resumed.next()!.seq);
    expect(resumed.next()).toBeUndefined();
    resumed.remove();
    expect(kernel.space.subscribe("context", types).next()?.stream).toBe("identity:owner");
  } finally { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); }
});
