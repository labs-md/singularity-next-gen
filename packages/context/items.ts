import type { Claim, SourceItem } from "@labs-md/unvrs";
import type { ProjectionEvent, Space } from "@singularity/kernel";

export class ContextItems {
  private seq = 0;
  readonly mentions = new Map<string, { item: string; id: string; recipient: string; principals: string[] }>();
  private readonly items = new Map<string, SourceItem>();
  private readonly readRoles = new Map<string, readonly string[]>();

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
    switch (type) {
      case "comment.mentioned": {
        const mention = event.data as { item: string; id: string; recipient: string; principals: string[] };
        this.mentions.set(stream, mention);
        this.items.set(stream, { ...base, source: mention.item, title: "Comment mention", body: mention.id, role: "discussion.read" });
        break;
      }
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
