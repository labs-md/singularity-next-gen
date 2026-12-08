import { coverage, mandateCommands, manageMandate } from "./mandates";
import { reservedStream, seatCommands, seatControl } from "./seats";
import { administer, AdministrationRefusal, type AdministrationCommand } from "./administration";
import { EventCatalog } from "./catalog";
import { authenticateCredential, credentialCommands, manageCredential } from "./credentials";
import { approvalSchema, expired, gateStream, pending, recordedHold, verifyApproval, type ApprovalProof } from "./gate";
import { canonicalJson, isObject, validate, type Schema } from "./json";
import type { Command, KernelModule, ModuleRoute } from "./modules";
import { kernelRecords, registerKernelRecords } from "./records";
import { openSpace, StreamConflict, type Event, type SpaceOptions } from "./space";

export type RefusalCode = "actor_unknown" | "not_delegated" | "outside_role" | "outside_cap" |
  "space_busy" | "outside_mandate" | "budget_exhausted" | "task_restricted" | "insufficient_evidence" | "approval_invalid" | "gate_closed" | "intent_inactive" | "stale" | "module_unknown" | "invalid_input" | "refused_by_module";
export type CommandResult = { status: "accepted"; events: Event[]; token?: string } | { status: "held" } |
  { status: "refused"; code: RefusalCode; message: string };

function refuse(code: RefusalCode, message: string): CommandResult { return { status: "refused", code, message }; }

const id: Schema = { type: "string" };
const names: Schema = { type: "array", items: id };
const intent = { id, goal: id, why: id, check: id, owner: id, whatWouldChange: id };
const administration = {
  "identity.register": { id, kind: { type: "enum", values: ["agent", "person", "code", "connector"] } },
  "identity.deactivate": { id }, "identity.assign": { id, roles: names },
  "identity.revokekey": { id, device: id },
  "identity.registerkey": { id, device: id, publicKey: id }, "role.set": { id, permits: names },
  "delegation.grant": { agent: id, principal: id, cap: names }, "delegation.revoke": { agent: id, principal: id },
  "intent.set": intent, "intent.change": intent, "intent.retire": { id },
} satisfies Record<AdministrationCommand["type"], Record<string, Schema>>;
function isAdministration(type: string): type is AdministrationCommand["type"] {
  return Object.hasOwn(administration, type);
}

export function openKernel(path: string, modules: readonly KernelModule[], options: Omit<SpaceOptions, "catalog"> = {}) {
  const catalog = new EventCatalog();
  registerKernelRecords(catalog);
  const routes = new Map<string, { module: KernelModule; route: ModuleRoute }>();
  const eventTypes = new Set(catalog.entries().map(entry => entry.type));
  for (const module of modules) {
    for (const [type, schemas] of Object.entries(module.events)) {
      if (eventTypes.has(type)) throw new Error("Duplicate event type " + type);
      eventTypes.add(type);
      for (const schema of "v" in schemas ? [schemas] : schemas) {
        catalog.register({ owner: module.name, consumers: [], ...schema, producer: module.name, type });
      }
    }
    for (const [type, route] of module.routes) {
      if (routes.has(type) || mandateCommands.has(type) || seatCommands.has(type) || isAdministration(type) || credentialCommands.has(type) || type === "gate.approve" || type === "gate.discard") throw new Error("Duplicate command type " + type);
      routes.set(type, { module, route });
    }
  }
  const space = openSpace(path, { ...options, catalog });
  const records = kernelRecords(space);

  // Changes that could create, remove or reshape an owner.
  function touchesOwnership(type: string, input: Record<string, unknown>) {
    const id = typeof input.id === "string" ? input.id : "";
    const list = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    if (type === "role.set") return list(input.permits).includes("*") || records.grantsAll(id);
    if (type === "identity.assign") return records.isOwner(id) || list(input.roles).some(records.grantsAll);
    if (type === "identity.deactivate") return records.isOwner(id);
    return false;
  }

  function checkPermission(actor: Command["actor"], principal: string | null, type: string) {
    const identity = actor && typeof actor.id === "string" && records.identity(actor.id);
    if (!identity || !identity.active || identity.kind !== actor.kind) return refuse("actor_unknown", "Expected an active actor of this kind.");
    if (type === "gate.approve" && actor.kind !== "person") return refuse("approval_invalid", "Only a person may approve.");
    // Agents, code and connectors never act on their own authority: they act for a person.
    if (actor.kind !== "person") {
      const delegation = typeof principal === "string" && records.delegation(actor.id, principal);
      if (!delegation) return refuse("not_delegated", "The agent has no delegation from this person.");
      if (!records.personPermits(principal!, type)) return refuse("outside_role", "The principal's roles do not permit this command.");
      if (!delegation.cap.includes(type)) return refuse("outside_cap", "The command exceeds the agent's delegation.");
    }
    if (actor.kind === "person") {
      if (principal !== null && principal !== actor.id) return refuse("not_delegated", "A person must act as themselves.");
      if (!records.personPermits(actor.id, type)) return refuse("outside_role", "The person's roles do not permit this command.");
    }
  }

  const now = () => space.now();
  type Verified = Awaited<ReturnType<typeof verifyApproval>>;
  function handle(command: Command, verified?: Verified, approved = false): CommandResult {
    if (!isObject(command) || !isObject(command.actor) || typeof command.type !== "string") {
      return refuse("invalid_input", "Expected a command with an actor and a type.");
    }
    const { actor, principal, type, expects } = command;
    const denied = checkPermission(actor, principal, type);
    if (denied) return denied;
    const admin = isAdministration(type) || credentialCommands.has(type);
    // Whoever holds the authority behind this command: the person, or the person an actor works for.
    const authority = actor.kind === "person" ? actor.id : principal!;
    // Delegations are a person's own decision: an agent can never widen or move its own authority.
    if ((type === "delegation.grant" || type === "delegation.revoke") && actor.kind !== "person") {
      return refuse("outside_role", "Only a person, acting in person, can manage delegations.");
    }
    if (admin && (type === "delegation.grant" || type === "delegation.revoke") &&
        isObject(command.input) && command.input.principal !== authority) {
      return refuse("not_delegated", "A person can only delegate their own authority.");
    }
    if (admin && isObject(command.input) && touchesOwnership(type, command.input) &&
        (actor.kind !== "person" || !records.isOwner(authority))) {
      return refuse("outside_role", "Only an owner, acting in person, can change who owns the space.");
    }
    if ((type === "identity.registerkey" || type === "identity.revokekey") && isObject(command.input) &&
        (actor.kind !== "person" || command.input.id !== actor.id)) {
      return refuse("outside_role", "A person can only manage approval keys for themselves.");
    }
    const intent = command.intent && records.intent(command.intent.id);
    if (!admin && type !== "gate.approve" && !intent?.active) return refuse("intent_inactive", "The command needs an active intent.");
    if (!isObject(expects)) return refuse("invalid_input", "Expected a map of stream versions.");
    for (const [stream, expected] of Object.entries(expects)) {
      if (!Number.isSafeInteger(expected) || expected < 0) return refuse("invalid_input", "Expected a nonnegative stream version.");
      const actual = space.streamVersion(stream);
      if (actual !== expected) return refuse("stale", new StreamConflict(stream, expected, actual).message);
    }
    const owned = routes.get(type);
    if (!owned && !mandateCommands.has(type) && !seatCommands.has(type) && !admin && type !== "gate.approve" && type !== "gate.discard") return refuse("module_unknown", "No module owns this command.");
    const schema = commands.get(type)!;
    if (typeof command.id !== "string" || !command.id.trim()) return refuse("invalid_input", "Expected a command id.");
    try { validate(schema, command.input, "input"); }
    catch (error) {
      if (error instanceof TypeError) return refuse("invalid_input", error.message);
      throw error;
    }
    if (type === "gate.discard") {
      const held = recordedHold(space, (command.input as { held: string }).held);
      if (!held || actor.kind !== "person" || held.command.actor.kind !== "person" || held.command.actor.id !== actor.id)
        return refuse("gate_closed", "Expected your own pending command.");
      return { status: "accepted", events: [space.append({ type: "gate.refused", v: 1, stream: held.event.stream,
        actor, principal, command: command.id, intent: held.event.intent, data: { code: "discarded" } }, { [held.event.stream]: 1 })] };
    }
    if (credentialCommands.has(type)) return manageCredential(space, command, now());
    if (type === "gate.approve") {
      const proof = command.input as ApprovalProof;
      const held = recordedHold(space, proof.held);
      if (!held) return refuse("gate_closed", "Expected a pending command.");
      const key = records.identity(actor.id)!.approvalKeys.find(k => k.device === proof.device);
      const principalId = held.command.principal ?? (held.command.actor.kind === "person" ? held.command.actor.id : null);
      if (!verified || verified.eventHash !== held.event.hash || verified.publicKey !== key?.publicKey ||
          (principalId !== null && principalId !== actor.id)) {
        return refuse("approval_invalid", "Expected a proof from the approving person's device.");
      }
      const transition = (type: string, data: unknown) => space.append({
        type, v: 1, stream: held.event.stream, actor, principal, intent: held.event.intent, command: command.id, data,
      }, { [held.event.stream]: 1 });
      if (expired(held.command, now())) {
        transition("gate.expired", {});
        return refuse("gate_closed", "The approval deadline has passed.");
      }
      const result = handle(held.command, undefined, true);
      if (result.status === "refused") {
        transition("gate.refused", { code: result.code });
        return result;
      }
      if (result.status !== "accepted") throw new Error("Approved command was held again");
      const receipt = transition("gate.approved", { device: proof.device, signature: proof.signature });
      return { status: "accepted", events: [...result.events, receipt] };
    }
    if (admin) {
      try { return { status: "accepted", events: [administer(space, command as AdministrationCommand)] }; }
      catch (error) {
        if (error instanceof AdministrationRefusal) return refuse("refused_by_module", error.message);
        if (error instanceof StreamConflict) return refuse("stale", error.message);
        throw error;
      }
    }
    if (mandateCommands.has(type)) return manageMandate(space, command, intent!.version);
    const seats = seatControl(space, records, command, intent!.version);
    if (seatCommands.has(type)) return seats.manage(routes);
    const stream = gateStream(command.id);
    if (!approved && space.streamVersion(stream) > 0) {
      const held = pending(space, command.id);
      if (held && canonicalJson(held.command) === canonicalJson(command)) return { status: "held" };
      return refuse("gate_closed", "This command id already has a gate record.");
    }
    if (command.expiresAt !== undefined) {
      const deadline = new Date(command.expiresAt);
      if (!Number.isFinite(deadline.getTime()) || deadline.toISOString() !== command.expiresAt) {
        return refuse("invalid_input", "Expected an ISO UTC approval deadline.");
      }
    }
    if (command.task !== undefined && (!isObject(command.task) || Object.keys(command.task).length !== 3 || typeof command.task.seat !== "string" ||
        typeof command.task.type !== "string" || typeof command.task.caseId !== "string")) return refuse("invalid_input", "Invalid task reference.");
    const taskSeat = owned!.route.seatless ? undefined : seats;
    const taskDecision = taskSeat?.decide(owned!.route, approved, routes);
    if (taskDecision && typeof taskDecision !== "function") return taskDecision;
    let outcome = owned!.route.run(space, command, approved);
    if ("refusal" in outcome) return refuse("refused_by_module", outcome.refusal);
    const restriction = taskSeat?.restrictEffects(outcome.events);
    if (restriction) return restriction;
    let release: ReturnType<typeof coverage>;
    if ("held" in outcome) {
      if (approved) throw new Error("Approved command was held again");
      const seat = seats.liveSeat;
      release = seat && coverage(space, command, seat);
      if (!release && seat?.uncovered === "refuse") return refuse("outside_mandate", "No active mandate covers this command.");
      if (!release) {
        const data = outcome.display ? { command, display: outcome.display } : { command };
        space.append({ type: "gate.held", stream, v: outcome.display ? 2 : 1, actor, principal,
          intent: { id: command.intent!.id, v: intent!.version }, command: command.id, data }, { [stream]: 0 });
        return { status: "held" };
      }
      outcome = owned!.route.run(space, command, true);
      if ("refusal" in outcome) return refuse("refused_by_module", outcome.refusal);
      if ("held" in outcome) throw new Error("Approved command was held again");
      const denied = taskSeat?.restrictEffects(outcome.events);
      if (denied) return denied;
    }
    const events = outcome.events.map(event => {
      if (!Object.hasOwn(owned!.module.events, event.type)) throw new Error("Module does not own event " + event.type);
      if (reservedStream.test(event.stream)) throw new Error("Reserved kernel stream");
      return { ...event, actor, principal, intent: { id: command.intent!.id, v: intent!.version }, command: command.id };
    });
    const batch = release ? [{ type: "gate.released", v: 1, data: release, stream, actor, principal,
      intent: { id: command.intent!.id, v: intent!.version }, command: command.id }, ...events] : events;
    const committed = space.appendBatch(batch, expects);
    if (taskDecision) committed.push(taskDecision());
    return { status: "accepted", events: committed };
  }

  // Make a new space usable: its first person, holding the owner role. Only possible on an empty log.
  function bootstrap(owner: string) {
    return space.transaction(() => {
      if (space.read({ throughSeq: 1 }).length) throw new Error("The space is already set up");
      const actor = { kind: "kernel", id: "bootstrap" } as const;
      const run = (action: Pick<AdministrationCommand, "type" | "input">, n: number) =>
        administer(space, { ...action, id: "bootstrap-" + n, actor, principal: null } as AdministrationCommand);
      return [
        run({ type: "identity.register", input: { id: owner, kind: "person" } }, 1),
        run({ type: "role.set", input: { id: "owner", permits: ["*"] } }, 2),
        run({ type: "identity.assign", input: { id: owner, roles: ["owner"] } }, 3),
      ];
    });
  }

  // A retried held command reports where it stands now: still held, approved, or closed.
  function heldOutcome(id: string): CommandResult {
    const gate = space.read({ stream: gateStream(id) });
    const last = gate.at(-1);
    if (last?.type === "gate.approved") {
      return { status: "accepted", events: space.eventsOfCommand(id).filter(e => !e.stream.startsWith("gate:")) };
    }
    if (last && last.type !== "gate.held") return refuse("gate_closed", "The held command was closed: " + last.type);
    const held = last && (last.data as { command: Command }).command;
    if (held && expired(held, now())) {
      return refuse("gate_closed", "The approval deadline has passed.");
    }
    return { status: "held" };
  }

  function decideOnce(command: Command, verified?: Verified) {
    return space.tryWrite(() => {
      if (!isObject(command) || typeof command.id !== "string" || !command.id.trim()) return handle(command, verified);
      let content: string;
      try { content = new Bun.CryptoHasher("sha256").update(canonicalJson(command)).digest("hex"); }
      catch (error) {
        if (error instanceof TypeError) return refuse("invalid_input", error.message);
        throw error;
      }
      // Command ids are unique per space. Clients must use unpredictable ids (random UUIDs), so no
      // caller can claim an id another caller will use.
      const saved = space.commandReceipt(command.id);
      if (saved) {
        if (saved.content !== content) return refuse("invalid_input", "Command id already used.");
        const result: CommandResult = JSON.parse(saved.result);
        return result.status === "held" ? heldOutcome(command.id) : result;
      }
      // A command recorded before receipts existed: never run it twice.
      if (space.hasRecordedCommand(command.id)) {
        const gate = space.read({ stream: gateStream(command.id) });
        if (gate[0]?.type === "gate.held") {
          if (canonicalJson((gate[0].data as { command: Command }).command) === canonicalJson(command)) {
            return heldOutcome(command.id);
          }
          return refuse("invalid_input", "Command id already used.");
        }
        return refuse("invalid_input", "This command id was used before retry records existed. The original request cannot be confirmed, so it is not run again.");
      }
      const before = space.head();
      const result = handle(command, verified);
      // Only a decision that changed the space is final, including a refusal that closed a held
      // command. A refusal that changed nothing is not stored: a retry is decided again against the
      // facts at that moment, and unknown callers write nothing.
      if (result.status !== "refused" || space.head() !== before) {
        // A credential's secret is returned once and never stored, not even in the retry receipt.
        const { token: _secret, ...kept } = result as CommandResult & { token?: string };
        space.saveCommandReceipt(command.id, content, JSON.stringify(kept));
      }
      return result;
    });
  }

  function decide(command: Command, verified?: Verified, wait = true) {
    const result = decideOnce(command, verified);
    if (result !== undefined) return result;
    const busy = refuse("space_busy", "Another writer holds the space. Retry this command.");
    if (!wait) return busy;
    const request = structuredClone(command);
    return (async () => {
      for (const delay of [10, 20, 40, 80, 160]) {
        await Bun.sleep(delay);
        const result = decideOnce(request, verified);
        if (result !== undefined) return result;
      }
      return busy;
    })();
  }

  async function approve(request: Command, wait: boolean) {
    // No writer lock is held during WebCrypto. Recheck the proof's inputs under the lock.
    const command = structuredClone(request);
    let verified: Verified;
    if (command.actor?.kind === "person" && isObject(command.input) &&
        typeof command.input.held === "string" && typeof command.input.device === "string" && typeof command.input.signature === "string") {
      const { held, device, signature } = command.input;
      verified = await verifyApproval(space, command.actor.id, { held, device, signature });
    }
    return decide(command, verified, wait);
  }

  const commands = new Map([...credentialCommands, ...mandateCommands]);
  for (const [name, schema] of seatCommands) commands.set(name, schema);
  for (const [name, properties] of Object.entries(administration)) commands.set(name, { type: "object", properties });
  commands.set("gate.approve", approvalSchema);
  commands.set("gate.discard", { type: "object", properties: { held: id } });
  for (const [name, { route }] of routes) commands.set(name, route.schema);
  return { space, modules, commands, checkPermission, bootstrap,
    authenticate: (token: string) => authenticateCredential(space, token, now()),
    intake(command: Command, { wait = true } = {}) {
      return isObject(command) && command.type === "gate.approve" ? approve(command, wait) : decide(command, undefined, wait);
    },
  };
}
