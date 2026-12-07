import type { Claim, SourceItem } from "@labs-md/unvrs";
import type { Actor, ContextContribution, KernelModule, ProjectionEvent, Space } from "@singularity/kernel";

export class ContextItems {
  private seq = 0;
  private readonly contributions = new Map<string, ContextContribution>();
  private readonly contributed = new Map<string, { event: ProjectionEvent; contribution: ContextContribution }>();
  private readonly items = new Map<string, SourceItem>();
  private readonly readRoles = new Map<string, readonly string[]>();

  constructor(modules: readonly KernelModule[]) {
    for (const module of modules) {
      for (const [type, contribution] of Object.entries(module.context ?? {})) this.contributions.set(type, contribution);
    }
  }

  canRead(space: Space, id: string, actor: Actor, principal: string | null) {
    if (space.head() !== this.seq) this.refresh(space);
    const entry = this.contributed.get(id);
    return entry?.contribution.canRead(space, entry.event, actor, principal);
  }

  pageRoles(space: Space, id: string) {
    if (space.head() !== this.seq) this.refresh(space);
    return this.readRoles.get(id);
  }

  refresh(space: Space) {
    for (const event of space.readLatest({ afterSeq: this.seq })) {
      this.apply(event);
      this.seq = event.seq;
    }
    return this.items.values();
  }

  private setReadRoles(event: ProjectionEvent) {
    this.readRoles.set(event.stream, (event.data as { readRoles: string[] }).readRoles);
  }

  private apply(event: ProjectionEvent) {
    const { stream, type } = event;
    const base = { id: stream, source: stream, version: String(event.streamVersion), author: event.actor.id,
      status: "accepted" as const };
    const contribution = this.contributions.get(type);
    if (contribution) {
      this.contributed.set(stream, { contribution, event });
      this.items.set(stream, { ...base, ...contribution.describe(event) });
      return;
    }
    switch (type) {
      case "intent.set":
      case "intent.changed": {
        const { goal, why } = event.data as { goal: string; why: string };
        this.items.set(stream, { ...base, title: goal, body: why, role: "intent.read", boot: { type: "intent", priority: 0 } });
        break;
      }
      case "intent.retired": this.items.delete(stream); break;
      case "page.created":
      case "page.revised": {
        const { title, body } = event.data as Claim;
        if (type === "page.created") this.setReadRoles(event);
        this.items.set(stream, { ...base, title, body, role: "page.read", scheme: "page" });
        break;
      }
      case "page.permissionsset":
      case "page.moved":
      case "page.templated":
      case "page.linked": {
        if (type === "page.permissionsset") this.setReadRoles(event);
        const item = this.items.get(stream);
        if (item) item.version = base.version;
        break;
      }
      case "task.created": {
        const { id, definitionOfDone } = event.data as { id: string; definitionOfDone: string };
        this.items.set(stream, { ...base, title: id, body: definitionOfDone, role: "work.tasks" });
        break;
      }
      case "task.proved": {
        const task = this.items.get(stream);
        if (task) {
          task.version = base.version;
          task.body += "\n" + (event.data as { proof: string }).proof;
        }
        break;
      }
      case "claim.recorded": {
        const id = "claim:" + event.id;
        const { title, body } = event.data as Claim;
        this.items.set(id, { ...base, id, source: id, title, body, status: "claim", role: "claim.read" });
        break;
      }
    }
  }
}
