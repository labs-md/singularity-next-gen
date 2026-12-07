import type { World } from "@singularity/sim";
import { salesSteward } from "../actors";

// The steward handles each new inquiry after one minute.
export default (world: World): World => ({
  ...world, actors: world.actors.flat().map(actor => actor.name === "steward" ? salesSteward(1, 0) : actor),
});
