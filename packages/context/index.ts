import { type Actor, type Claim, type ContextSource, type Resolver, type SourceEvent, type SourceItem } from "@labs-md/unvrs";
import { kernelRecords, type openKernel } from "@singularity/kernel";
import { pageVisibility } from "@singularity/modules";
import { ContextItems } from "./items";

export { createDriver, type ContextDriver } from "@labs-md/unvrs";
type Kernel = ReturnType<typeof openKernel>;
type Options = { intent?: string; resolvers?: ReadonlyMap<string, Resolver> };

export class SpaceContext implements ContextSource {
  readonly space: string;
  readonly resolvers: ReadonlyMap<string, Resolver>;
  private readonly deliveries = new Set<() => Promise<void>>();
  private readonly stops = new Set<() => void>();
  private readonly index = new ContextItems();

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
    if (item.id.startsWith("mention:")) {
      const mention = this.index.mentions.get(item.id);
      if (mention?.recipient !== who.id || !mention.principals.includes(principal ?? who.id)) return false;
      const query = this.kernel.modules.find(module => module.name === "discussion")?.queries?.get("discussion.read");
      return this.kernel.space.readTransaction(() => {
        const thread = query?.run(this.kernel.space, { item: mention.item }, actor, principal) as { comments: { id: string }[] } | null;
        return !!thread?.comments.some(comment => comment.id === mention.id);
      });
    }
    if (item.id.startsWith("page:")) {
      const roles = this.index.pageRoles(this.kernel.space, item.id);
      return !!roles && !!pageVisibility(this.kernel.space, actor, principal)?.(roles);
    }
    return !this.kernel.checkPermission(actor, principal, item.role);
  }

  *items(): Iterable<SourceItem> {
    for (const item of this.index.refresh(this.kernel.space)) yield structuredClone(item);
  }

  claim(who: Actor, claim: Claim) {
    const identity = kernelRecords(this.kernel.space).identity(who.id);
    if (!identity || !this.options.intent) throw new Error("Capture requires an identity and an intent.");
    const result = this.kernel.intake({ id: crypto.randomUUID(), type: "claim.record", expects: {},
      actor: { id: who.id, kind: identity.kind }, principal: who.principal ?? null,
      intent: { id: this.options.intent }, input: claim }, { wait: false });
    if (!(result instanceof Promise) && result.status === "refused") throw new Error(result.code + ": " + result.message);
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
