# Run a space on your machine

Use Bun and a local disk that supports SQLite locking. Run these commands from a recursive checkout on `your-machine` as the account that will own the data.

```sh
umask 077
bun install --frozen-lockfile
export SNG_INSTALL="$PWD/install"
export SPACE_DIR="$PWD/data/team"
(cd deploy && bun install --frozen-lockfile && bun alchemy.run.ts)
bun "$SNG_INSTALL/service.js" init "$SPACE_DIR"
bun "$SNG_INSTALL/service.js" bootstrap "$SPACE_DIR" owner
```

Choose installation and data directories outside the checkout for a permanent deployment. Alchemy builds a Bun service bundle and installs it with its local File resource. Deployment state lives in `$SNG_INSTALL/.alchemy`. The service needs Bun and the bundle. Each data directory has a space database and a separate `identity.db`. Keep a trusted offline copy of the identity file after initialization. It records which space belongs here.

## Serve and connect

```sh
SNG_PORT=3000 bun "$SNG_INSTALL/service.js" serve "$SPACE_DIR"
```

Run this foreground command under your machine's process supervisor. Set its working directory, Bun executable and data directory to absolute paths. Configure it to restart on failure and send SIGTERM on stop. The service stops taking requests, drains active requests and closes SQLite. For another space, repeat setup with a different directory and port.

The listener binds to localhost. From a workstation on the private network, run `ssh -N -L 3000:localhost:3000 your-machine` and connect to `http://localhost:3000`. Restrict SSH access to trusted users on that network. A credential-free `GET /health` returns 204 with an empty body. The service delivers pending approval notifications to standard output with their event type and sequence. The subscription resumes at the last acknowledged sequence after a restart. Consumers can deduplicate by sequence within the space.

## Credentials

Use the local CLI under the space owner's operating system account. Local file access grants administrative access. Issue one credential per caller.

```sh
export SNG_SPACE="$SPACE_DIR/space.db"
export SNG_ACTOR='{"id":"owner","kind":"person"}'
bun run sng --json credential.issue '{"id":"issue-session","intent":null,"expects":{},"input":{"id":"session","identity":"owner"}}'
```

Save the returned token in the caller's secret store. Supply it as a bearer token when posting JSON to an operation. For example, with the token in `SNG_TOKEN`:

```sh
curl --fail -H "Authorization: Bearer $SNG_TOKEN" -d '{}' http://localhost:3000/kernel.verifyLog
```

Use `credential.revoke` with the session id to revoke access. See the [interface guide](../packages/interface/README.md) for delegation, expiry and credential scope.

## Backup and restore

```sh
bun "$SNG_INSTALL/service.js" backup "$SPACE_DIR" "$PWD/backup-1"
```

Use a new backup directory each time. SQLite takes a consistent snapshot while writers continue. Store the snapshot and its sha256 manifest in trusted storage. Protect them like the live space. The manifest detects corruption. Its authenticity depends on who can write to the backup store.

Stop the service and all other clients that open the database file directly. With the original identity file in the data directory, run:

```sh
bun "$SNG_INSTALL/service.js" restore "$SPACE_DIR" "$PWD/backup-1"
```

Restore checks a staged copy against the manifest, the saved identity and the kernel's event hash chain before renaming it into place. It also checks the identity of an existing target. Restart the service and call `kernel.verifyLog`. Restore rolls back credentials and revocations to the snapshot as well. Review and revoke any sessions that should no longer work before reconnecting clients.

## Upgrades

Take a backup and retain the previous service bundle. Stop the service, check out the release, update submodules and run `bun install --frozen-lockfile`. Deploy again with the same `SNG_INSTALL`, then restart with the same data directory. Check health and make an authenticated read. If an upgrade fails, stop it and restore the previous bundle and matching backup before restarting.

Run the local deployment proof from a recursive checkout:

```sh
bun install
bun run verify
bash scripts/deploy-check.sh
```

The last command uses a temporary installation, an operating-system-assigned port and local Alchemy state. It checks credential refusals, subscription delivery and the restored log while excluding a write that was in progress at backup time.
