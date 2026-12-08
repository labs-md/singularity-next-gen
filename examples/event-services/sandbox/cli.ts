import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generation, initialize, names } from "./setup";
import { serve } from "./server";

const [mode, path] = process.argv.slice(2);
if (!path || !["init", "serve", "links"].includes(mode))
  throw new Error("Usage: bun run sandbox init|serve|links <directory>");
const dir = resolve(path);
const port = Number(Bun.env.SNG_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SNG_PORT.");
if (mode === "serve") {
  const app = await serve(dir, port);
  console.log("Lantern Rental is listening on " + app.server.url);
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, async () => {
      await app.close();
      process.exit(0);
    });
} else {
  const tokens =
    mode === "init"
      ? await initialize(dir)
      : JSON.parse(readFileSync(join(generation(dir), "credentials.json"), "utf8"));
  for (const [id, name] of Object.entries(names))
    console.log(name + " (" + id + ")  http://localhost:" + port + "/#" + tokens[id]);
}
