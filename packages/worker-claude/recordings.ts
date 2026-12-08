import Anthropic from "@anthropic-ai/sdk";
import { fenceRetrievedText } from "@labs-md/unvrs";
import { canonicalJson } from "@singularity/kernel";
import { mkdirSync, writeFileSync, readFileSync, linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export type Request = Anthropic.MessageCreateParamsNonStreaming;
export type Failure = "rate_limit" | "authentication" | "bad_request" | "api_error" | "connection";
export class WorkerFailure extends Error {
  constructor(readonly reason: Failure | "refusal" | "max_tokens" | "no_proposal" | "turn_limit" | "unexpected_stop",
    readonly details?: Anthropic.Message["stop_details"]) {
    super("Worker escalation required: " + reason);
  }
}

export class MissingRecording extends Error {}

type Attempt = { response: Anthropic.Message } | { failure: Failure; retryable: boolean };
function classify(error: unknown): Attempt {
  if (error instanceof Anthropic.RateLimitError) return { failure: "rate_limit", retryable: true };
  if (error instanceof Anthropic.AuthenticationError) return { failure: "authentication", retryable: false };
  if (error instanceof Anthropic.BadRequestError) return { failure: "bad_request", retryable: false };
  if (error instanceof Anthropic.APIError) {
    if (error instanceof Anthropic.APIConnectionError) return { failure: "connection", retryable: true };
    const status = error.status ?? 0;
    return { failure: "api_error", retryable: status === 408 || status === 409 || status >= 500 };
  }
  return { failure: "api_error", retryable: false };
}
export function hash(value: string) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export const maxAttemptsPerCall = 3;
export const maxValidatedGenerations = 2;
export type RecordingOptions = {
  apiKey?: string;
  beforeLiveCall?: () => void;
  onLiveUsage?: (usage: Anthropic.Usage) => void;
  mode: "record" | "replay";
  directory: string;
  validateResponse?: (response: Anthropic.Message) => void;
  onUsage?: (request: string, usage: Anthropic.Usage) => void;
};

function withoutCredential(value: string, key = process.env.ANTHROPIC_API_KEY) {
  if (key && value.includes(key)) throw new Error("A recording contains the configured credential.");
  return value;
}

// Publish only complete files. Concurrent readers can never see a partial response.
function publish(path: string, value: string, key?: string) {
  const temporary = path + "." + crypto.randomUUID();
  writeFileSync(temporary, withoutCredential(value, key), { flag: "wx", mode: 0o600 });
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
}

export class Recordings {
  private client?: Anthropic;

  constructor(private readonly options: RecordingOptions) {
    if (options.mode === "record") mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  }

  fence(value: unknown) {
    const body = canonicalJson(value);
    const id = hash(body);
    const path = join(this.options.directory, id + ".boundary");
    if (this.options.mode === "record") {
      const fenced = fenceRetrievedText(body);
      publish(path, fenced.slice(0, fenced.indexOf("\n")));
    }
    let boundary: string;
    try { boundary = readFileSync(path, "utf8"); }
    catch (error) { throw new MissingRecording("Missing fence for request data " + id, { cause: error }); }
    if (!/^DATA-[a-f0-9-]{36}$/.test(boundary) || body.includes(boundary)) throw new Error("Invalid data fence " + id);
    return boundary + "\n" + body + "\n" + boundary;
  }

  private async live(request: Request): Promise<Attempt> {
    withoutCredential(canonicalJson(request), this.options.apiKey);
    this.options.beforeLiveCall?.();
    let response: Anthropic.Message;
    try {
      this.client ??= new Anthropic({ maxRetries: 0, apiKey: this.options.apiKey, logLevel: "off" });
      response = await this.client.messages.create(request);
    } catch (error) {
      return classify(error);
    }
    this.options.onLiveUsage?.(response.usage);
    return { response };
  }

  // Only a validated turn is reusable. Older attempt files can still supply a successful replay.
  async validated<T>(request: Request, parse: (response: Anthropic.Message) => T): Promise<T> {
    const json = canonicalJson(request);
    const id = hash(json);
    const path = join(this.options.directory, id + ".accepted.json");
    if (await Bun.file(path).exists()) {
      const record = JSON.parse(readFileSync(path, "utf8"));
      if (canonicalJson(record.request) !== json) throw new Error("Recording request mismatch " + id);
      const result = parse(record.response);
      this.options.onUsage?.(id, record.response.usage);
      return result;
    }
    if (this.options.mode === "replay" || await Bun.file(join(this.options.directory, id + ".1.json")).exists()) {
      const legacy = new Recordings({ ...this.options, mode: "replay", onUsage: undefined });
      try {
        const response = await legacy.call(request);
        const result = parse(response);
        this.options.onUsage?.(id, response.usage);
        return result;
      } catch (error) {
        if (this.options.mode === "replay") throw error;
      }
    }
    let invalid = 0, failures = 0;
    for (;;) {
      const outcome = await this.live(request);
      if ("failure" in outcome) {
        if (!outcome.retryable || ++failures >= maxAttemptsPerCall) throw new Error("Model request failed: " + outcome.failure);
        await Bun.sleep((1 + Math.random()) * 100 * 2 ** (failures - 1));
        continue;
      }
      const { response } = outcome;
      this.options.onUsage?.(id, response.usage);
      let result: T;
      try {
        result = parse(response);
      } catch (error) {
        if (++invalid >= maxValidatedGenerations) throw error;
        failures = 0;
        continue;
      }
      const data = JSON.stringify({ request, response });
      publish(path, data, this.options.apiKey);
      if (readFileSync(path, "utf8") !== data) throw new Error("Concurrent recordings differ for request " + id);
      return result;
    }
  }

  async call(request: Request, maxAttempts = maxAttemptsPerCall) {
    const json = canonicalJson(request);
    const id = hash(json);
    for (let attempt = 1; ; attempt++) {
      const path = join(this.options.directory, id + "." + attempt + ".json");
      const file = Bun.file(path);
      if (!(await file.exists())) {
        if (this.options.mode === "replay") throw new MissingRecording("Missing recording for request " + id + " attempt " + attempt);
        const outcome = await this.live(request);
        if (this.options.validateResponse) {
          if ("failure" in outcome) throw new WorkerFailure(outcome.failure);
          this.options.validateResponse(outcome.response);
        }
        const data = JSON.stringify({ request, outcome });
        publish(path, data, this.options.apiKey);
        if (readFileSync(path, "utf8") !== data) throw new Error("Concurrent recordings differ for request " + id);
      }
      const record = JSON.parse(readFileSync(path, "utf8")) as { request: Request; outcome: Attempt };
      if (canonicalJson(record.request) !== json) throw new Error("Recording request mismatch " + id);
      const outcome = record.outcome;
      if ("response" in outcome) {
        this.options.onUsage?.(id, outcome.response.usage);
        return outcome.response;
      }
      if (!outcome.retryable || attempt >= maxAttempts) throw new WorkerFailure(outcome.failure);
      if (this.options.mode === "record") await Bun.sleep((1 + Math.random()) * 100 * 2 ** (attempt - 1));
    }
  }
}
