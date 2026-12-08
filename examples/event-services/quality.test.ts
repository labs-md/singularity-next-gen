import { expect, test } from "bun:test";
import { qualityRun } from "./quality";

test("a false amount engages the hold, routes the next visitor and lets a person restore service", async () => {
  expect(await qualityRun(true)).toMatchObject({ beforeLift: { graded: 4, bad: 2, held: true }, heldAfter: false,
    afterRecovery: { graded: 2, bad: 0, held: false },
    afterRelapse: { graded: 4, bad: 2, held: true }, handovers: ["quality_hold"], ownerTasks: 2, grades: 16 });
});
test("correct answers keep the desk live", async () => {
  expect(await qualityRun(false)).toMatchObject({ beforeLift: { graded: 3, bad: 0, held: false }, heldAfter: false,
    handovers: [], ownerTasks: 0, grades: 6 });
});
