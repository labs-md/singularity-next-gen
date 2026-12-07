import { runContractTests } from "@labs-md/unvrs/contract";
import { createDriver } from "../index";
import { openFixture } from "./fixture";

runContractTests(createDriver, { createFixture: async () => (await openFixture()).fixture });
