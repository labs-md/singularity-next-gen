import { actor } from "../actor";
import world from "./world";

export default { ...world, actors: [actor("owner", { async start(ctx) {
  const answer = await ctx.command("role.set", {});
  if ((answer as { status: string }).status !== "accepted") throw new Error("unexpected answer");
} })] };
