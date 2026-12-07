import { expect, spyOn, test } from "bun:test";
import { openFixture } from "./tests/fixture";

test("recall reads new events and current authority after the first recall", async () => {
  const { api, command, fixture, source } = await openFixture();
  const { space } = source.kernel;
  const caller = { actor: { id: "owner", kind: "person" as const }, principal: null };
  try {
    await command("page.create", { id: "guide", title: "Garden", body: "Notes", readRoles: [] });
    space.appendBatch(Array.from({ length: 3000 }, () => ({ ...caller, stream: "background",
      type: "note.ignored", v: 1, data: { type: "ignored", id: "background" }, command: null, intent: null })));
    const read = space.readLatest.bind(space);
    let count = 0;
    const reads = spyOn(space, "readLatest").mockImplementation(range => {
      const events = read(range);
      count += events.length;
      return events;
    });
    try {
      const recall = (query: string) => api.call("context.recall", { query }, caller);
      await recall("garden");
      console.log("Cold recall", count, "events read from a log of", space.head());
      count = 0;
      expect(await recall("garden")).toMatchObject({ value: [{ id: "page:guide" }] });
      console.log("Warm recall", count, "events read");
      expect(count).toBeLessThan(100);
      await command("page.revise", { id: "guide", title: "Flowers", body: "Notes" });
      count = 0;
      expect(await recall("flowers")).toMatchObject({ value: [{ version: "2" }] });
      console.log("Recall after one revision", count, "events read");
      expect(count).toBeLessThan(100);
    } finally { reads.mockRestore(); }
  } finally { await fixture.close!(); }
});
