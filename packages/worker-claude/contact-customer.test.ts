import type Anthropic from "@anthropic-ai/sdk";
import { Messages } from "@anthropic-ai/sdk/resources/messages";
import { modelDrivers, examplePrices } from "../../examples/event-services/contact-model";
import { personas } from "../../examples/event-services/personas";
import { customerTurn } from "../sim/persona";
import { expect, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const directory = join(import.meta.dir, "../../examples/event-services/contact-fixtures");

test("lost requests and dropped drafts retry once and leave a failed turn recordable", async () => {
  const copy = mkdtempSync(join(tmpdir(), "contact-customer-"));
  const p = { ...personas[85], faults: [] };
  const drafts = customerTurn(p, 1, "", () => 0);
  const fixture = Array.from(new Bun.Glob("*.1.json").scanSync(directory))[0];
  const sample: Anthropic.Message = (await Bun.file(join(directory, fixture)).json()).outcome.response;
  const response = (texts: string[], asked = true): Anthropic.Message => ({
    ...sample, stop_reason: "tool_use", content: [{
      type: "tool_use", id: "drafts", name: "customer_drafts", input: { drafts: texts.map((text) => ({ text, asked })) },
      caller: { type: "direct" },
    }],
  });
  const create = spyOn(Messages.prototype, "create")
    .mockResolvedValueOnce(response(["Where is my order?"], false))
    .mockResolvedValueOnce(response([]))
    .mockResolvedValueOnce(response(["Can I talk to a staff member?"]));
  try {
    const record = modelDrivers({ directory: copy, mode: "record" }, true, examplePrices).customer!;
    await expect(record(p, drafts, [])).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(2);
    expect(Array.from(new Bun.Glob("*.json").scanSync(copy))).toHaveLength(0);
    const recovered = await record(p, drafts, []);
    expect(recovered[0]).toMatchObject({ asked: true, text: "Can I talk to a staff member?" });
    const replayed = modelDrivers({ directory: copy, mode: "replay" }, true, examplePrices).customer!;
    expect(await replayed(p, drafts, [])).toEqual(recovered);
    expect(create).toHaveBeenCalledTimes(3);
  } finally {
    create.mockRestore();
    rmSync(copy, { recursive: true, force: true });
  }
});

test("re-recording replaces a legacy failed L2 attempt with a reusable customer turn", async () => {
  const copy = mkdtempSync(join(tmpdir(), "contact-legacy-"));
  cpSync(directory, copy, { recursive: true });
  const p = personas[0];
  const files = Array.from(new Bun.Glob("*.1.json").scanSync(copy));
  for (const file of files) {
    const path = join(copy, file);
    const record = await Bun.file(path).json();
    if (typeof record.request.system !== "string") continue;
    const data = JSON.parse(record.request.messages[0].content.split("\n")[1]);
    if (data.persona.goal !== p.goal) continue;
    const { response } = record.outcome;
    await Bun.write(path, JSON.stringify({ ...record, outcome: { failure: "authentication", retryable: false } }));
    const create = spyOn(Messages.prototype, "create").mockResolvedValue(response);
    try {
      for (const mode of ["record", "replay"] as const) {
        const customer = modelDrivers({ directory: copy, mode }, true, examplePrices).customer!;
        expect(await customer(p, data.drafts, data.history)).toHaveLength(data.drafts.length);
      }
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      rmSync(copy, { recursive: true, force: true });
    }
    return;
  }
  rmSync(copy, { recursive: true, force: true });
  throw new Error("Missing collection fixture");
});
