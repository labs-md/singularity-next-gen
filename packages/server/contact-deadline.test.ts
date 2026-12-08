import { expect, test } from "bun:test";
import { openKernel } from "@singularity/kernel";
import { operations } from "../interface";
import { contact } from "../modules/contact";
import { sweepDeadline } from "../modules/contact/deadline";
import { contactDeadline } from "./contact-deadline";

test("spaces without a contact policy do no deadline work", async () => {
  for (const modules of [[], [contact]]) {
    const kernel = openKernel(":memory:", modules);
    try {
      let tick!: () => Promise<void>;
      const calls: string[] = [], errors: unknown[] = [];
      const stop = contactDeadline(kernel, { ...operations(kernel), async call(name) { calls.push(name); } },
        "10", run => { tick = run; return () => {}; }, error => errors.push(error)).start();
      await tick();
      await stop();
      expect(calls).toEqual([]);
      expect(errors).toEqual([]);
      expect(kernel.space.head()).toBe(0);
    } finally { kernel.space.close(); }
  }
});

test("an unexpected refusal or failure is reported once and later conversations still run", async () => {
  const errors: unknown[] = [], checked: string[] = [];
  const refusal = { status: "refused", code: "intent_inactive" };
  const failure = new Error("check failed");
  const queue = ["idle", "refused", "failed", "accepted"].map(id => ({ id, pending: id !== "idle" }));
  await sweepDeadline(async () => ({ value: queue }), async id => {
    checked.push(id);
    if (id === "refused") return refusal;
    if (id === "failed") throw failure;
    return { status: "accepted" };
  }, error => errors.push(error));
  expect(checked).toEqual(["refused", "failed", "accepted"]);
  expect(errors).toEqual([{ conversation: "refused", outcome: refusal }, failure]);
});
