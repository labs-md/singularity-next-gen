import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import alchemy from "alchemy";
import { File } from "alchemy/fs";
import { FileSystemStateStore } from "alchemy/state";

const destination = process.env.SNG_INSTALL;
if (!destination) throw new Error("Set SNG_INSTALL to the deployment directory.");
const root = resolve(destination);
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "../packages/server/main.ts")],
  target: "bun",
});
if (!build.success) throw new AggregateError(build.logs, "Service build failed.");
mkdirSync(root, { recursive: true, mode: 0o700 });
const app = await alchemy("singularity", {
  rootDir: root,
  stage: "local",
  noTrack: true,
  stateStore: scope => new FileSystemStateStore(scope),
});
await File("service", { path: join(root, "service.js"), content: await build.outputs[0].text() });
await app.finalize();
