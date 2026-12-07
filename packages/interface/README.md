# Interface

Run `bun run sng --help` to list the operations from the kernel and standard modules.

Point `SNG_SPACE` at an initialized space database. The CLI and MCP over stdio trust the local process on your own machine. For those transports, set `SNG_ACTOR` to a JSON object with the registered actor's `kind` and `id`. Set `SNG_PRINCIPAL` to the person's id when acting on their behalf.

- CLI users can run `bun run sng --json kernel.verifyLog '{}'`. A refusal has exit code 1.
- Start the HTTP server with `bun packages/interface/http.ts`. It listens on localhost and uses `SNG_PORT` (default 3000). For remote access, put a trusted TLS proxy in front on a private network. Send the token as `Authorization: Bearer <token>` and a JSON object in a POST to `/<operation>`.
- Start the MCP server with `bun packages/interface/mcp.ts`. It accepts one JSON-RPC message per line over stdio. Discover the input schemas with `tools/list`.
- In process, use `operations(kernel).list()` for descriptions, schemas and permission names. Use `operations(kernel).call(name, input, caller)` for commands and reads.

Issue your first HTTP credential through the local CLI. This example assumes your registered person id is `owner`.

```sh
bun run sng --json credential.issue '{"id":"issue-session","intent":null,"expects":{},"input":{"id":"session","identity":"owner"}}'
```

Keep the returned `token` secret. It appears only in the issue response. For a delegate, set `input.identity` to the actor's id and `input.principal` to your person id. To set an expiry, include `input.expiresAt` as an ISO UTC timestamp with milliseconds. To revoke, submit `credential.revoke` with the credential id in `input.id`.

A command takes `id`, `intent`, `expects` and `input`. For example, the input to `task.create` can be:

```json
{"id":"request-1","intent":{"id":"delivery"},"expects":{"task:review":0},"input":{"id":"review","definitionOfDone":"Record the review"}}
```

A read returns its result under `value`. A command returns `accepted` with events, `held`, or `refused` with a code and message. To approve a held command, read its `spaceId` and command from `gate.held`, sign `approvalDigest(spaceId, command)` with the person's registered device key, then submit the proof to `gate.approve`.
