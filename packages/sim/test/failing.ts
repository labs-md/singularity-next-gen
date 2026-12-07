import world, { scenarios as passing } from "./world";
import { refused } from "../scenario";

export default world;
export const scenarios = [{ ...passing[0], expect: [refused("signal.send", "stale")] }];
