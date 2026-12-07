import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import alchemy from "alchemy";
import { File, Folder } from "alchemy/fs";
import { FileSystemStateStore } from "alchemy/state";

const destination = process.env.SNG_INSTALL;
if (!destination) throw new Error("Set SNG_INSTALL to the deployment directory.");
process.umask(0o077);
const root = resolve(destination);
const data = resolve(process.env.SNG_DATA_DIR ?? join(root, "data"));
const port = process.env.SNG_PORT ?? "3000";
if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("SNG_PORT must be an integer from 0 to 65535.");
const bind = process.env.SNG_BIND ?? "localhost";
if (!["localhost", "127.0.0.1", "::1"].includes(bind)) throw new Error("SNG_BIND must be a loopback address.");
// Keep paths literal in both the environment file and the systemd unit.
for (const path of [root, data, process.execPath]) {
  if (!/^[\w./ +@-]+$/.test(path)) throw new Error("Unsupported character in deployment path.");
}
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
await Folder("data", { path: data, delete: false });
await File("environment", {
  path: join(root, "service.env"),
  content: `SNG_PORT=${port}\nSNG_BIND=${bind}\nSNG_DATA_DIR="${data}"\n`,
});
await File("unit", {
  path: join(root, "singularity.service"),
  content: `[Unit]
Description=Singularity space

[Service]
EnvironmentFile=${root}/service.env
ExecStart="${process.execPath}" "${root}/service.js" serve
Restart=on-failure
KillSignal=SIGTERM
UMask=0077

[Install]
WantedBy=default.target
`,
});
await app.finalize();
