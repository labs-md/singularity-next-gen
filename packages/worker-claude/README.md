# Claude worker

Pass `createWorker(options)` to `runWorker` in place of a scripted worker. The caller supplies `commands(task, card)` from the mandate. It returns a map from allowed command names to concrete kernel object schemas. The optional `playbook(task, card)` callback returns page text retrieved under the worker's delegation. The driver includes the whole boot card and task in the conversation. A strict tool request allows at most 20 tools and 24 optional fields across them; a mandate beyond that fails when the tools are built, before any request.

The default model is `claude-haiku-5-5`, with low effort and an 8192-token output limit. The model thinks before it calls a tool, and thinking counts toward the limit, so a low limit cuts turns short and escalates them needlessly. Set `model`, `effort` and `maxTokens` to override these. Use `onUsage(requestHash, usage)` for token accounting, including cache reads and writes.

Set `mode` to `record` and choose a private recording `directory` for each independent run. Set `ANTHROPIC_API_KEY` in the environment. Each JSON file holds the request body and either the full message or a classified failure. Its name contains the SHA-256 of the canonical request and the attempt number. The directory also holds the data fences needed to reconstruct the exact prompt. Existing attempts in the same directory are reused. Recordings contain the task, retrieved text and model output.

Set `mode` to `replay` with the same directory and inputs to run offline. Keep the boundary files with the JSON files. A missing file raises a recording error. The fixtures in this package are hand-written.

The driver queues validated proposals in call order until the model ends its turn. The first proposal uses the task's case ID. Additional proposals use the JSON pair of the task's case ID and the proposal index, starting at one. The simulator submits them through the ordinary command path. A refusal, output limit, empty proposal set, unexpected stop or exhausted request raises `WorkerFailure`. The caller must catch it around `runWorker` and escalate the task using `reason`; the contact center wires this in. A refusal also carries the model's `stop_details` in `details`.

Run `bun run worker:live-check` to issue one small request with a credential. It writes its recording under `.scratch/worker-live`.
