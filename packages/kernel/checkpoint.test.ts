import { expect, test } from "bun:test";
import { openKernel, rebuild, checkpointProjections, type Projection } from "./index";

test("projection checkpoints isolate caller mutations, historical reads and rolled-back writes", () => {
  const kernel = openKernel(":memory:", []);
  const { space } = kernel;
  const projection: Projection<string[]> = {
    init: () => [],
    apply(state, event) {
      state.push(event.type);
      return state;
    },
  };
  try {
    kernel.bootstrap("owner");
    const expected = rebuild(space, projection);
    checkpointProjections(space);
    rebuild(space, projection);
    checkpointProjections(space);
    rebuild(space, projection).push("caller mutation");
    expect(rebuild(space, projection)).toEqual(expected);
    expect(rebuild(space, projection, { throughSeq: 1 })).toEqual(expected.slice(0, 1));
    expect(() =>
      space.transaction(() => {
        const result = kernel.intake(
          {
            id: "temp",
            type: "role.set",
            intent: null,
            input: { id: "temp", permits: [] },
            actor: { kind: "person", id: "owner" },
            principal: null,
            expects: {},
          },
          { wait: false },
        );
        expect(result).toMatchObject({ status: "accepted" });
        expect(rebuild(space, projection)).toEqual([...expected, "role.set"]);
        checkpointProjections(space);
      }),
    ).toThrow("between transactions");
    expect(rebuild(space, projection)).toEqual(expected);
  } finally {
    space.close();
  }
});
