import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContractFixture } from "@labs-md/unvrs/contract";
import type { Resolver, SourceEvent, SourceItem } from "@labs-md/unvrs";
import { defineModule, kernelRecords, openKernel, type CommandResult } from "@singularity/kernel";
import { knowledge, work } from "@singularity/modules";
import { bootstrapSpace, operations, type Caller } from "../../interface";
import { SpaceContext } from "../index";

// A userspace module preserves the suite's external ids, versions and sources.
const entry = { type: "object", properties: { id: { type: "string" }, item: { type: "json" } } } as const;
const notice = { type: "object", properties: { id: { type: "string" }, type: { type: "enum", values: ["changed", "ignored"] } } } as const;
const notebook = defineModule({
  name: "notebook", projections: {},
  events: { "note.written": { v: 1, schema: entry }, "note.changed": { v: 1, schema: notice },
    "note.ignored": { v: 1, schema: notice } },
  commands: {
    "note.write": { schema: entry, decide(_, { input }) {
      return { events: [{ type: "note.written", v: 1, stream: input.id, data: input }] };
    } },
    "note.notify": { schema: notice, decide(_, { input }) {
      return { events: [{ type: "note." + input.type, v: 1, stream: input.id, data: input }] };
    } },
  },
});

class NotebookContext extends SpaceContext {
  override *items() {
    yield* super.items();
    const notes = new Map<string, SourceItem>();
    for (const event of this.kernel.space.readLatest()) {
      if (event.type === "note.written") {
        const { item } = event.data as { item: SourceItem };
        notes.set(item.id, item);
      }
    }
    yield* notes.values();
  }
  override subscribe(types: readonly string[], receive: (event: SourceEvent) => Promise<void> | void) {
    const noteType = (type: string) => type === "changed" || type === "ignored" ? "note." + type : type;
    return super.subscribe(types.map(noteType), event => receive({
      ...event, type: event.type.replace(/^note\./, ""),
    }));
  }
}

const owner: Caller = { actor: { id: "owner", kind: "person" }, principal: null };
export async function openFixture() {
  const dir = mkdtempSync(join(tmpdir(), "context-"));
  let seq = 0;
  const kernel = openKernel(join(dir, "space.db"), [knowledge, work, notebook], {
    space: "workspace", idGenerator: () => String(++seq),
  });
  bootstrapSpace(kernel, owner.actor.id);
  const api = operations(kernel);
  const resolvers = new Map<string, Resolver>();
  const source = new NotebookContext(kernel, { intent: "test", resolvers });
  let serial = 0;
  async function command(type: string, input: unknown, caller = owner) {
    const result = await api.call(type, { id: "cmd-" + ++serial, input, intent: { id: "test" }, expects: {} }, caller) as CommandResult;
    if (result.status !== "accepted") throw new Error(JSON.stringify(result));
  }
  const intent = { id: "test", goal: "Keep observations", why: "Review work", check: "Review", owner: "owner", whatWouldChange: "Evidence" };
  const records = kernelRecords(kernel.space);
  const fixture: ContractFixture = {
    source,
    async putIdentity(id, identity) {
      if (!records.identity(id)) await command("identity.register", { id, kind: identity.kind });
      if (!identity.active) return command("identity.deactivate", { id });
      for (const role of identity.roles) {
        if (!records.role(role)) await command("role.set", { id: role, permits: rolePermissions(role) });
      }
      await command("identity.assign", { id, roles: [...identity.roles, ...(identity.kind === "person" ? ["delegate"] : [])] });
    },
    async setDelegation(agent, principal, roles) {
      const held = records.identity(principal)!.roles;
      const cap = roles.flatMap(rolePermissions);
      // Grant while the principal has the full cap, then restore current roles.
      await command("role.set", { id: "grantor", permits: cap });
      await command("identity.assign", { id: principal, roles: [...held, "grantor"] });
      await command("delegation.grant", { agent, principal, cap }, { actor: { id: principal, kind: "person" }, principal: null });
      await command("identity.assign", { id: principal, roles: held });
    },
    putItem: item => command("note.write", { id: item.id, item }),
    setResolver(scheme, resolver) { resolvers.set(scheme, resolver); },
    async emit({ type, itemId }) { await command("note.notify", { type, id: itemId }); await source.flush(); },
    close() { source.close(); kernel.space.close(); rmSync(dir, { recursive: true, force: true }); },
  };
  try {
    await command("intent.set", intent);
    await command("role.set", { id: "delegate", permits: ["delegation.grant"] });
    return { fixture, source, api, command, intent };
  } catch (error) { await fixture.close!(); throw error; }
}
function rolePermissions(role: string) {
  return role === "claims" ? [role, "claim.record", "claim.read"] : [role];
}
