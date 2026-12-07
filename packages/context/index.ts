import { type Actor, type Claim, type ContextSource, type Resolver, type SourceEvent, type SourceItem } from "@labs-md/unvrs";
import { kernelRecords, type openKernel } from "@singularity/kernel";
import { readPage } from "@singularity/modules";

export { createDriver, type ContextDriver } from "@labs-md/unvrs";
type Kernel = ReturnType<typeof openKernel>;
type Options = { intent?: string; resolvers?: ReadonlyMap<string, Resolver> };

export class SpaceContext implements ContextSource {
  readonly space: string;
  readonly resolvers: ReadonlyMap<string, Resolver>;
  private readonly deliveries = new Set<() => Promise<void>>();
  private readonly stops = new Set<() => void>();

  constructor(readonly kernel: Kernel, private readonly options: Options = {}) {
    this.space = kernel.space.name;
    this.resolvers = options.resolvers ?? new Map();
  }

  authorize(who: Actor) {
    const records = kernelRecords(this.kernel.space);
    const identity = records.identity(who.id);
    if (!identity?.active) return;
    if (identity.kind === "person") {
      if (who.principal != null && who.principal !== who.id) return;
      return identity.roles;
    }
    if (!who.principal) return;
    const grant = records.delegation(who.id, who.principal);
    if (grant) return grant.cap.filter(permission => records.personPermits(who.principal!, permission));
  }

  canRead(who: Actor, _roles: readonly string[], item: SourceItem) {
    const identity = kernelRecords(this.kernel.space).identity(who.id);
    if (!identity) return false;
    const actor = { id: who.id, kind: identity.kind };
    const principal = who.principal ?? null;
    if (item.id.startsWith("page:")) return !!readPage(this.kernel.space, item.id.slice(5), actor, principal);
    return !this.kernel.checkPermission(actor, principal, item.role);
  }

  *items(): Iterable<SourceItem> {
    const items = new Map<string, SourceItem>();
    for (const event of this.kernel.space.readLatest()) {
      const { stream, type } = event;
      const base = { id: stream, source: stream, version: String(event.streamVersion), author: event.actor.id,
        status: "accepted" as const };
      switch (type) {
        case "intent.set":
        case "intent.changed": {
          const { goal, why } = event.data as { goal: string; why: string };
          items.set(stream, { ...base, title: goal, body: why, role: "intent.read", boot: { type: "intent", priority: 0 } });
          break;
        }
        case "intent.retired": items.delete(stream); break;
        case "page.created":
        case "page.revised": {
          const { title, body } = event.data as Claim;
          items.set(stream, { ...base, title, body, role: "page.read", scheme: "page" });
          break;
        }
        case "page.permissionsset":
        case "page.linked": {
          const item = items.get(stream);
          if (item) item.version = base.version;
          break;
        }
        case "task.created": {
          const { id, definitionOfDone } = event.data as { id: string; definitionOfDone: string };
          items.set(stream, { ...base, title: id, body: definitionOfDone, role: "work.tasks" });
          break;
        }
        case "task.proved": {
          const task = items.get(stream);
          if (task) {
            task.version = base.version;
            task.body += "\n" + (event.data as { proof: string }).proof;
          }
          break;
        }
        case "claim.recorded": {
          const id = "claim:" + event.id;
          const { title, body } = event.data as Claim;
          items.set(id, { ...base, id, source: id, title, body, status: "claim", role: "claim.read" });
          break;
        }
      }
    }
    yield* items.values();
  }

  claim(who: Actor, claim: Claim) {
    const identity = kernelRecords(this.kernel.space).identity(who.id);
    if (!identity || !this.options.intent) throw new Error("Capture requires an identity and an intent.");
    const result = this.kernel.intake({ id: crypto.randomUUID(), type: "claim.record", expects: {},
      actor: { id: who.id, kind: identity.kind }, principal: who.principal ?? null,
      intent: { id: this.options.intent }, input: claim });
    if (result instanceof Promise || result.status !== "accepted") throw new Error("Claim refused.");
    return "claim:" + result.events[0].id;
  }

  subscribe(types: readonly string[], receive: (event: SourceEvent) => void | Promise<void>) {
    if (!types.length) return () => {};
    const cursor = this.kernel.space.subscribeLive(crypto.randomUUID(), types, true);
    let active = true;
    let pending: Promise<void> | undefined;
    async function deliver() {
      while (active) {
        const event = cursor.next();
        if (!event) return;
        const itemId = event.type === "claim.recorded" ? "claim:" + event.id : event.stream;
        await receive({ type: event.type, itemId });
        if (active) cursor.acknowledge(event.seq);
      }
    }
    const drain = () => pending ??= Promise.resolve().then(deliver).finally(() => { pending = undefined; });
    this.deliveries.add(drain);
    const timer = setInterval(() => { void drain().catch(() => {}); }, 50);
    timer.unref();
    const stop = () => {
      if (!active) return;
      active = false;
      detach();
      this.stops.delete(stop);
      clearInterval(timer);
      this.deliveries.delete(drain);
      cursor.remove();
    };
    const detach = this.kernel.space.onClose(stop);
    this.stops.add(stop);
    return stop;
  }

  close() { for (const stop of this.stops) stop(); }

  async flush() {
    await Promise.all(Array.from(this.deliveries, drain => drain()));
  }
}
