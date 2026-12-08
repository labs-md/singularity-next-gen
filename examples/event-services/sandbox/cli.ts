import { resolve } from "node:path";
import { initialize, names, rotate, links } from "./setup";
import { publicOrigin } from "./origin";
import { serve } from "./server";

const [mode, path] = process.argv.slice(2);
if (!path || !["init", "serve", "links"].includes(mode))
  throw new Error("Usage: bun run sandbox init|serve|links <directory>");
if (process.argv.length > 4 && !(mode === "links" && process.argv.length === 6 && process.argv[4] === "--rotate"))
  throw new Error("Usage: sandbox links <directory> [--rotate <person>]");
const base = publicOrigin();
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
      : process.argv[4] === "--rotate"
        ? rotate(dir, process.argv[5])
        : links(dir);
  for (const [id, name] of Object.entries(names).filter(([id]) => tokens[id]))
    console.log(name + " (" + id + ")  " + (base ?? "http://localhost:" + port) + "/#" + tokens[id]);
}
