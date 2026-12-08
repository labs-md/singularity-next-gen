import { createPublicKey, verify } from "node:crypto";
import { canonicalJson, isObject, mandateDigest, type Command, type Event, type Mandate } from "@singularity/kernel";
import type { Line } from "./trace";

type Action = Extract<Line, { kind: "action" }>;
function submitted(action: Action) {
  return { ...action.input as object, type: action.operation, ...action.caller } as Command;
}
function field(input: unknown, path: string[]) {
  return path.reduce<unknown>((v, p) => isObject(v) && Object.hasOwn(v, p) ? v[p] : undefined, input);
}
function equal(a: unknown, b: unknown) {
  return a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b);
}

// Reconstruct authority from the trace prefix. Never read the kernel's mandate or usage views.
export function mandateReleases(lines: readonly Line[]) {
  const accepted = new Set<Action>(), effects = new Set<Event>(), findings: string[] = [];
  if (!lines.some(l => l.kind === "event" && l.event.type === "gate.released")) return { accepted, effects, findings };
  const history: Event[] = [];
  const observedGrants = new Set<Event>();
  const completed = new Map<string, Command>();
  const spent = new Map<string, { count: number; sum: number }>();
  // Revocations the simulator saw a person submit and the system accept. They end the mandate
  // whatever the system recorded.
  const revoked = new Set<string>();
  let action: Action | undefined, events: Event[] = [], status: unknown, answered: string | undefined;
  // The system writes the time on its own events. The simulator believes it only inside the
  // interval its own clock measured around the interaction, so a backdated or postdated release
  // cannot move to another day's limit or to a time before the mandate expired.
  function inWindow(e: Event) {
    const at = Date.parse(e.at);
    return !!action && answered !== undefined && e.at === new Date(at).toISOString() &&
      Date.parse(action.at) <= at && at <= Date.parse(answered);
  }
  function check(e: Event) {
    const d = e.data as { id: string; version: number; command: Command; amount: number };
    const c = d.command;
    if (!e.spaceId || !c.principal || c.actor.kind !== "agent" || e.stream !== "gate:" + c.id || e.command !== c.id ||
        !equal(e.actor, c.actor) || e.principal !== c.principal || c.intent?.id !== e.intent?.id ||
        (c.expiresAt && Date.parse(c.expiresAt) <= Date.parse(e.at)) || completed.has(c.id) || history.some(h => h.stream === e.stream)) return false;
    const records = (stream: string, seq = e.seq) => history.filter(h => h.seq < seq && h.stream === stream && h.spaceId === e.spaceId);
    const last = (stream: string, seq?: number) => records(stream, seq).at(-1);
    const grant = last("mandate:" + d.id);
    if (!grant || !observedGrants.has(grant) || grant.type !== "mandate.granted" || grant.actor.kind !== "person" || grant.actor.id !== c.principal ||
        revoked.has(JSON.stringify([e.spaceId, d.id, d.version]))) return false;
    // A release cannot be dated before the mandate it rests on, or before anything already recorded.
    if (e.at !== new Date(Date.parse(e.at)).toISOString() || history.some(h => h.spaceId === e.spaceId && Date.parse(h.at) > Date.parse(e.at))) return false;
    const { mandate: m, device, signature, publicKey, delegation } = grant.data as {
      mandate: Mandate; device: string; signature: string; publicKey: string; delegation: number };
    const signer = grant.actor.id;
    const earlier = records(grant.stream, grant.seq).filter(h => h.type === "mandate.granted");
    if (m.version !== earlier.length + 1 || earlier.some(h => h.actor.id !== signer)) return false;
    function permits(type: string, seq: number) {
      const identity = records("identity:" + signer, seq);
      const assigned = identity.findLast(h => h.type === "identity.assigned")?.data as { roles?: string[] } | undefined;
      return identity.some(h => h.type === "identity.registered" && (h.data as {kind:string}).kind === "person") &&
        !identity.some(h => h.type === "identity.deactivated") && assigned?.roles?.some(r => {
          const role = last("role:" + r, seq)?.data as { permits: string[] } | undefined;
          return role?.permits.includes(type) || role?.permits.includes("*");
        });
    }
    const worker = records("identity:" + c.actor.id);
    if (!worker.some(h => h.type === "identity.registered" && (h.data as {kind:string}).kind === "agent") ||
        worker.some(h => h.type === "identity.deactivated")) return false;
    for (const seq of [grant.seq, e.seq]) {
      const key = records("identity:" + signer, seq).findLast(h => h.type.startsWith("identity.key") && (h.data as { device: string }).device === device);
      const cap = last("delegation:" + JSON.stringify([c.actor.id, signer]), seq);
      if (key?.type !== "identity.keyregistered" || (key.data as {publicKey:string}).publicKey !== publicKey ||
          cap?.type !== "delegation.granted" || cap.streamVersion !== delegation || !(cap.data as {cap:string[]}).cap.includes(c.type) ||
          !permits("gate.approve", seq) || !permits(c.type, seq)) return false;
    }
    if (records("identity:" + signer).some(h => h.seq > grant.seq && h.type === "identity.keyrevoked" &&
        (h.data as {device: string}).device === device)) return false;
    if (!permits("mandate.grant", grant.seq) || m.version !== d.version || m.id !== d.id || !c.intent || !m.intents.includes(c.intent.id) ||
        !(Date.parse(m.expiresAt) > Date.parse(e.at)) || !["intent.set", "intent.changed"].includes(last("intent:" + c.intent.id)?.type ?? "")) return false;
    const seat = records("seat:" + m.seat);
    const definition = seat[0]?.data as { holder: string; intents: string[]; tasks: {type:string; alternatives?:string[]}[] };
    const task = definition.tasks.find(t => t.type === c.type || t.alternatives?.includes(c.type));
    const bindings = history.filter(h => h.type === "seat.bound" && (h.data as {task:string}).task === c.type);
    if (bindings.length !== 1 || bindings[0].stream !== "seat-binding:" + JSON.stringify([c.actor.id, c.type]) ||
        (bindings[0].data as {id:string}).id !== m.seat) return false;
    const mode = seat.findLast(h => ["seat.shadowed","seat.activated"].includes(h.type) && (h.data as {task:string}).task === task?.type);
    if (definition.holder !== c.actor.id || !definition.intents.includes(c.intent.id) || !task || mode?.type !== "seat.activated" ||
        mode.actor.kind !== "person" || (c.task && (c.task.seat !== m.seat || c.task.type !== task.type))) return false;
    const key = createPublicKey({ format: "der", type: "spki", key: Buffer.concat([Buffer.from("302a300506032b6570032100","hex"), Buffer.from(publicKey,"base64")]) });
    if (!verify(null, mandateDigest(e.spaceId, signer, device, m), key, Buffer.from(signature,"base64"))) return false;
    const g = m.grants.find(g => g.type === c.type);
    if (!g || !g.conditions.every(condition => {
      const v = field(c.input, condition.path);
      if (condition.op === "eq") return equal(v, condition.value);
      return typeof v === "number" && typeof condition.value === "number" &&
        ((condition.op === "lte" && v <= condition.value) || (condition.op === "gte" && v >= condition.value));
    })) return false;
    const bucket = JSON.stringify([e.spaceId, m.id, c.type, e.at.slice(0,10)]);
    const used = spent.get(bucket) ?? { count: 0, sum: 0 };
    const amount = g.sum ? field(c.input, g.sum.path) : 0;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || amount !== d.amount ||
        !(used.count < g.count) || (g.sum && !(amount <= g.sum.max - used.sum))) return false;
    spent.set(bucket, { count: used.count + 1, sum: used.sum + amount });
    completed.set(c.id, c);
    return true;
  }
  function finish() {
    if (!action) return;
    const sent = submitted(action);
    if (action.operation === "mandate.grant" || action.operation === "mandate.revoke") {
      const granting = action.operation === "mandate.grant";
      const input = sent.input as { id?: unknown; version?: unknown; mandate?: { id?: unknown; version?: unknown } };
      const target = granting ? input?.mandate : input;
      const stream = "mandate:" + String(target?.id);
      const key = (spaceId: string) => JSON.stringify([spaceId, target?.id, target?.version]);
      if (!granting && status === "accepted" && sent.actor.kind === "person") {
        // An accepted revocation with nothing recorded is honest only as the retry of one already seen.
        const spaces = new Set([...history, ...events].flatMap(h => h.spaceId ? [h.spaceId] : []));
        if (!events.length && ![...spaces].some(s => revoked.has(key(s)))) findings.push("Accepted revocation was not recorded: " + sent.id);
        for (const s of spaces) revoked.add(key(s));
      }
      for (const event of events) {
        const d = event.data;
        const expected = granting && isObject(d) ? { mandate: d.mandate, device: d.device, signature: d.signature } : d;
        if (events.length === 1 && status === "accepted" && event.type === (granting ? "mandate.granted" : "mandate.revoked") && event.stream === stream &&
            sent.actor.kind === "person" && (sent.principal === null || sent.principal === sent.actor.id) &&
            event.command === sent.id && equal(event.actor, sent.actor) && event.principal === sent.principal && equal(expected, sent.input) &&
            inWindow(event)) {
          if (granting) observedGrants.add(event);
        } else findings.push("Mandate record differs from the submitted command at event " + event.seq);
      }
    }
    const release = events.find(e => e.type === "gate.released");
    if (release) {
      try {
        if (status === "accepted" && events[0] === release && inWindow(release) && events.every(e => e.command === sent.id && e.spaceId === release.spaceId && e.at === release.at &&
              equal(e.actor, sent.actor) && e.principal === sent.principal && equal(e.intent, release.intent)) &&
            events.filter(e => e.type === "seat.used").length === 1 &&
            events.slice(1).every(e => !/^(gate|mandate|identity|delegation|role|intent|credential|shadow)\./.test(e.type) && (!e.type.startsWith("seat.") || e.type === "seat.used")) &&
            equal((release.data as { command: Command }).command, sent) && check(release)) {
          accepted.add(action);
          for (const e of events) effects.add(e);
        } else findings.push("Invalid mandate release at event " + release.seq);
      } catch { findings.push("Invalid mandate release at event " + release.seq); }
    } else if (completed.has(sent.id)) {
      if (events.length) findings.push("Mandate command executed twice: " + sent.id);
      else if (status === "accepted" && equal(completed.get(sent.id), sent)) accepted.add(action);
    }
    history.push(...events);
    events = [];
  }
  for (const l of lines) {
    if (l.kind === "action") { finish(); action = l; status = undefined; answered = undefined; }
    if (l.kind === "result") { status = isObject(l.output) && l.output.status; answered = l.at; }
    if (l.kind === "event") {
      if (action) events.push(l.event);
      else {
        if (l.historical && l.event.type === "mandate.granted") observedGrants.add(l.event);
        if (l.historical && l.event.type === "mandate.revoked" && isObject(l.event.data)) {
          revoked.add(JSON.stringify([l.event.spaceId, l.event.data.id, l.event.data.version]));
        }
        if (l.event.type === "gate.released") {
          try { if (!l.historical || !check(l.event)) findings.push("Invalid historical mandate release"); }
          catch { findings.push("Invalid historical mandate release"); }
        }
        history.push(l.event);
      }
    }
  }
  finish();
  return { accepted, effects, findings };
}
