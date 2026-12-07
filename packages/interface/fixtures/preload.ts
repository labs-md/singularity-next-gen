import { mock } from "bun:test";
import { sessionKernel } from "./kernel";
import { operations } from "../index";
import { configuredCaller } from "../runtime";

// Use the production entry points with a repeatable clock and event ids.
mock.module("../runtime", () => ({
  configuredCaller,
  runtime() {
    const kernel = sessionKernel(Bun.env.SNG_SPACE!);
    return { api: operations(kernel), close: () => kernel.space.close() };
  },
}));
