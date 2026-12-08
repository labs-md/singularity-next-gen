import { defineModule, isObject, rebuild, type Projection, type ProjectionQuery,
  type Space } from "@singularity/kernel";
import { object, record, string, strings } from "../schema";
import { entries } from "../entries";

type State = "proposed" | "confirmed" | "started" | "done" | "rejected" | "cancelled";
interface Assignment {
  id: string;
  task: string;
  assignee: string;
  state: State;
  proof?: string;
  checked?: string[];
}
interface Task {
  id: string;
  definitionOfDone: string;
  intent: { id: string; v: number };
  proofs: string[];
  item?: string;
  role?: string;
  dueAt?: string;
  plannedStart?: string;
  project?: string;
  checklist?: string[];
}

const taskInput = object({ id: string, definitionOfDone: string });
// The routing module produces these updates. Work owns their schema and interpretation.
const routeUpdate = object({ definitionOfDone: string, closed: { type: "boolean" } });
export const routedTaskUpdate = { v: 1, owner: "work", schema: object({ id: string, routeUpdate }) } as const;
export function updateRoutedTask(id: string, definitionOfDone: string, closed: boolean) {
  return record("task.routeupdated", "task:" + id, { id, routeUpdate: { definitionOfDone, closed } }).events;
}
const proposal = object({ id: string, task: string, assignee: string });
const dates = { dueAt: string, plannedStart: string };
const creation = { ...object({ ...taskInput.properties, ...dates, project: string, checklist: strings }),
  optional: ["dueAt", "plannedStart", "project", "checklist"] } as const;
const schedule = { ...object({ id: string, ...dates }), optional: ["dueAt", "plannedStart"] } as const;
const scheduleChange = { ...object({ ...schedule.properties,
  clear: { type: "array", items: { type: "enum", values: ["dueAt", "plannedStart"] } } }),
  optional: ["dueAt", "plannedStart", "clear"] } as const;
const move = object({ id: string, project: string });
const projectInput = object({ id: string, title: string });
const projects = entries<{ id: string; title: string; intent: string }>("project.created");
const tick = object({ id: string, step: string });
const idOnly = object({ id: string });
const completion = object({ id: string, proof: string });
const proof = { ...object({ ...completion.properties, checked: strings }), optional: ["checked"] } as const;
const proofVersions = [{ v: 1, schema: completion }, { v: 2, schema: proof, upcast: (data: unknown) => data }];
function validTime(value: string) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && (value === time.toISOString() || value === time.toISOString().replace(".000Z", "Z"));
}
function validSchedule({ plannedStart, dueAt }: Pick<Task, "dueAt" | "plannedStart">) {
  return [plannedStart, dueAt].every(time => time === undefined || validTime(time)) &&
    (plannedStart === undefined || dueAt === undefined || Date.parse(plannedStart) <= Date.parse(dueAt));
}
const tasks: Projection<Map<string, Task>> = {
  outputSchema: { type: "object", additionalProperties: { type: "object" } },
  init: () => new Map(),
  apply(state, event) {
    if (["task.created", "task.routed", "payment.reviewrouted"].includes(event.type)) {
      const data = event.data as Pick<Task, "id" | "definitionOfDone">;
      return new Map(state).set(data.id, { ...data, intent: event.intent!, proofs: [] });
    }
    if (event.type === "task.scheduled") {
      const data = event.data as Pick<Task, "id" | "plannedStart" | "dueAt">;
      const { plannedStart, dueAt, ...task } = state.get(data.id)!;
      return new Map(state).set(data.id, { ...task, ...data });
    }
    if (event.type === "task.moved") {
      const { id, project } = event.data as { id: string; project: string };
      return new Map(state).set(id, { ...state.get(id)!, project });
    }
    // Current and upcast historical events carry the same update on the routed task's stream.
    if (event.stream.startsWith("task:") && isObject(event.data) && isObject(event.data.routeUpdate)) {
      const id = event.stream.slice(5);
      const task = state.get(id);
      const { definitionOfDone, closed } = event.data.routeUpdate;
      if (!task?.item || typeof definitionOfDone !== "string" || typeof closed !== "boolean") return state;
      const proofs = closed ? [...task.proofs, definitionOfDone] : task.proofs;
      return new Map(state).set(id, { ...task, definitionOfDone, proofs });
    }
    if (event.type === "task.proved") {
      const { id, proof } = event.data as { id: string; proof: string };
      const task = state.get(id)!;
      return new Map(state).set(id, { ...task, proofs: [...task.proofs, proof] });
    }
    return state;
  },
};

const assignments: Projection<Map<string, Assignment>> = {
  outputSchema: { type: "object", additionalProperties: { type: "object" } },
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "assignment.proposed") {
      const data = event.data as Pick<Assignment, "id" | "task" | "assignee">;
      return new Map(state).set(data.id, { ...data, state: "proposed" });
    }
    if (event.type === "assignment.ticked") {
      const { id, step } = event.data as { id: string; step: string };
      const assignment = state.get(id)!;
      return new Map(state).set(id, { ...assignment, checked: [...assignment.checked ?? [], step] });
    }
    const next = transitions.get(event.type);
    if (!next) return state;
    const data = event.data as { id: string; proof?: string };
    return new Map(state).set(data.id, { ...state.get(data.id)!, ...data, state: next });
  },
};
const transitions = new Map<string, State>([
  ["assignment.confirmed", "confirmed"], ["assignment.started", "started"],
  ["assignment.completed", "done"], ["assignment.rejected", "rejected"], ["assignment.cancelled", "cancelled"],
]);
const activeIdentities: Projection<Set<string>> = {
  outputSchema: { type: "array", items: { type: "string" } },
  init: () => new Set(),
  apply(state, event) {
    if (event.type !== "identity.registered" && event.type !== "identity.deactivated") return state;
    const id = event.stream.slice("identity:".length);
    const next = new Set(state);
    if (event.type === "identity.registered") next.add(id);
    else next.delete(id);
    return next;
  },
};

// Confirming, rejecting, starting and completing belong to the assignee alone.
// Cancelling is a management action, open to anyone the roles permit.
function transition(type: string, byAssignee: boolean, ...from: State[]) {
  return {
    schema: idOnly,
    decide({ assignments }: { assignments: Map<string, Assignment> },
      { input, actor }: { input: { id: string }; actor: { id: string } }) {
      const current = assignments.get(input.id);
      if (!current || !from.includes(current.state)) return { refusal: "Invalid assignment transition." };
      if (byAssignee && actor.id !== current.assignee) return { refusal: "Only the assignee can do this." };
      return record(type, "assignment:" + input.id, input);
    },
  };
}

function isActive(assignment: Assignment) {
  return ["confirmed", "started", "proposed"].includes(assignment.state);
}

function taskStatus(task: Task, group: Assignment[]) {
  if (task.proofs.length) return "done";
  if (group.some(a => a.state === "started")) return "inProgress";
  if (!group.some(isActive) && group.some(a => a.state === "cancelled")) return "cancelled";
  return "open";
}

function editRefusal(task: Task, assignments: Map<string, Assignment>) {
  const group = Array.from(assignments.values()).filter(a => a.task === task.id);
  const status = taskStatus(task, group);
  if (status === "done" || status === "cancelled") return { refusal: "Cannot edit a " + status + " task." };
}

const module = defineModule({
  name: "work",
  projections: { tasks, assignments, activeIdentities, projects },
  events: {
    "task.created": [{ v: 1, schema: taskInput }, { v: 2, schema: creation, upcast: data => data }],
    "project.created": { v: 1, schema: object({ ...projectInput.properties, intent: string }) },
    "task.moved": { v: 1, schema: move },
    "task.scheduled": { v: 1, schema: schedule }, "assignment.ticked": { v: 1, schema: tick },
    "task.proved": proofVersions, "assignment.completed": proofVersions,
    "assignment.proposed": { v: 1, schema: proposal },
    "assignment.confirmed": { v: 1, schema: idOnly }, "assignment.started": { v: 1, schema: idOnly },
    "assignment.rejected": { v: 1, schema: idOnly }, "assignment.cancelled": { v: 1, schema: idOnly },
  },
  commands: {
    "project.create": { schema: projectInput, decide({ projects }, { input, intent }) {
      if (!input.id.trim() || !input.title.trim() || projects.has(input.id)) return { refusal: "Expected a new project id and title." };
      return record("project.created", "project:" + input.id, { ...input, intent: intent!.id });
    } },
    "task.move": { schema: move, decide({ tasks, assignments, projects }, { input, intent }) {
      const task = tasks.get(input.id);
      if (!task) return { refusal: "Unknown task." };
      const refusal = editRefusal(task, assignments);
      if (refusal) return refusal;
      if (task.intent.id !== intent!.id || projects.get(input.project)?.intent !== task.intent.id) {
        return { refusal: "Expected a project for the task's intent." };
      }
      if (task.project === input.project) return { refusal: "The task is already in this project." };
      return record("task.moved", "task:" + input.id, input);
    } },
    "task.schedule": { schema: scheduleChange, decide({ tasks, assignments }, { input, intent }) {
      const task = tasks.get(input.id);
      if (!task) return { refusal: "Unknown task." };
      const refusal = editRefusal(task, assignments);
      if (refusal) return refusal;
      if (task.intent.id !== intent!.id) return { refusal: "Expected the task's intent." };
      const clear = new Set(input.clear ?? []);
      if (clear.has("dueAt") && input.dueAt !== undefined || clear.has("plannedStart") && input.plannedStart !== undefined) {
        return { refusal: "A time cannot be both set and cleared." };
      }
      const dueAt = clear.has("dueAt") ? undefined : input.dueAt ?? task.dueAt;
      const plannedStart = clear.has("plannedStart") ? undefined : input.plannedStart ?? task.plannedStart;
      if (!validSchedule({ dueAt, plannedStart })) return { refusal: "Invalid task schedule." };
      if (dueAt === task.dueAt && plannedStart === task.plannedStart) return { refusal: "The schedule is unchanged." };
      const data = { id: input.id, ...(dueAt && { dueAt }), ...(plannedStart && { plannedStart }) };
      return record("task.scheduled", "task:" + input.id, data);
    } },
    "assignment.tick": { schema: tick, decide({ tasks, assignments }, { input, actor }) {
      const assignment = assignments.get(input.id);
      if (assignment?.state !== "started" || assignment.assignee !== actor.id) return { refusal: "Expected the working assignee." };
      if (!tasks.get(assignment.task)?.checklist?.includes(input.step) || assignment.checked?.includes(input.step)) {
        return { refusal: "Expected an unchecked step from the task checklist." };
      }
      return record("assignment.ticked", "assignment:" + input.id, input);
    } },
    "task.create": { schema: creation, decide({ tasks, projects }, { input, intent }) {
      if (!input.id.trim() || !input.definitionOfDone.trim()) return { refusal: "Expected a task id and definition of done." };
      if (tasks.has(input.id)) return { refusal: "Task already exists." };
      if (!validSchedule(input)) return { refusal: "Invalid task schedule." };
      if (input.project !== undefined && projects.get(input.project)?.intent !== intent!.id) return { refusal: "Expected a project for this intent." };
      const steps = input.checklist ?? [];
      if (steps.some(step => !step.trim()) || new Set(steps).size !== steps.length) return { refusal: "Expected distinct named steps." };
      return { events: [{ type: "task.created", stream: "task:" + input.id, v: 2, data: input }] };
    } },
    "assignment.propose": { schema: proposal, decide({ tasks, assignments, activeIdentities }, { input }) {
      if (!input.id.trim() || assignments.has(input.id)) return { refusal: "Expected a new assignment id." };
      if (!tasks.has(input.task)) return { refusal: "Unknown task." };
      if (!activeIdentities.has(input.assignee)) return { refusal: "Expected an active assignee." };
      return record("assignment.proposed", "assignment:" + input.id, input);
    } },
    "assignment.confirm": transition("assignment.confirmed", true, "proposed"),
    "assignment.start": transition("assignment.started", true, "confirmed"),
    "assignment.reject": transition("assignment.rejected", true, "proposed"),
    "assignment.cancel": transition("assignment.cancelled", false, "proposed", "confirmed", "started"),
    "assignment.complete": { schema: completion, decide({ assignments, tasks }, { input, actor }) {
      const assignment = assignments.get(input.id);
      if (assignment?.state !== "started") return { refusal: "Expected a started assignment." };
      if (actor.id !== assignment.assignee) return { refusal: "Only the assignee can do this." };
      if (!input.proof.trim()) return { refusal: "Expected proof of completion." };
      const checklist = tasks.get(assignment.task)!.checklist;
      const data = checklist ? { ...input, checked: checklist.filter(step => assignment.checked?.includes(step)) } : input;
      return { events: [
        { type: "assignment.completed", v: 2, stream: "assignment:" + input.id, data },
        { type: "task.proved", v: 2, stream: "task:" + assignment.task, data: { ...data, id: assignment.task } },
      ] };
    } },
  },
});

function taskRows(space: Space, actor: string) {
  const byTask = new Map<string, Assignment[]>();
  for (const assignment of rebuild(space, assignments).values()) {
    const group = byTask.get(assignment.task) ?? [];
    group.push(assignment);
    byTask.set(assignment.task, group);
  }
  return Array.from(rebuild(space, tasks).values(), task => {
    const group = byTask.get(task.id) ?? [];
    const status = taskStatus(task, group);
    const mine = group.some(a => isActive(a) && a.assignee === actor);
    return { task: { ...task, status }, mine, group };
  }).sort((a, b) => {
    const due = (task: Task) => task.dueAt ? Date.parse(task.dueAt) : Infinity;
    return due(a.task) - due(b.task) || a.task.id.localeCompare(b.task.id);
  });
}

const list = { type: "array", items: { type: "object" } };
// Views over other people's work show where each task stands, not what it contains: the
// definition of done, the proof and the checklist steps stay behind `work.tasks`.
function summary(task: Task & { status: string }) {
  return { id: task.id, status: task.status, intent: task.intent.id,
    ...(task.project ? { project: task.project } : {}), ...(task.dueAt ? { dueAt: task.dueAt } : {}),
    ...(task.plannedStart ? { plannedStart: task.plannedStart } : {}),
    ...(task.checklist ? { steps: task.checklist.length } : {}) };
}
const empty = object({});
const views: Record<string, ProjectionQuery> = {
  "work.mine": { schema: empty, outputSchema: list, permission: "work.mine",
    run: (space, _, actor) => taskRows(space, actor.id).filter(r => r.mine && r.task.status !== "done").map(r => r.task) },
  "work.project": { schema: idOnly, permission: "work.project", outputSchema: { type: "object" },
    run(space, { id }, actor) {
      type Row = ReturnType<typeof summary> & { stepsDone?: number };
      const groups: Record<string, Row[]> = { open: [], inProgress: [], done: [], cancelled: [] };
      for (const { task, group } of taskRows(space, actor.id)) {
        if (task.project !== id) continue;
        const row = summary(task);
        if (task.checklist) {
          const state = task.status === "done" ? "done" : "started";
          const checked = group.filter(a => a.state === state).flatMap(a => a.checked ?? []);
          groups[task.status]!.push({ ...row, stepsDone: new Set(checked).size });
        } else {
          groups[task.status]!.push(row);
        }
      }
      return groups;
    } },
};
for (const name of ["work.overdue", "work.duesoon"]) {
  views[name] = { schema: empty, outputSchema: list, permission: name, run(space, _, actor) {
    const now = space.now().getTime();
    return taskRows(space, actor.id).map(r => r.task).filter(task => {
      if (!task.dueAt || task.status === "done" || task.status === "cancelled") return false;
      const remaining = Date.parse(task.dueAt) - now;
      return name === "work.overdue" ? remaining < 0 : remaining >= 0 && remaining <= 7 * 86_400_000;
    }).map(summary);
  } };
}
export const work = { ...module, queries: new Map([...module.queries, ...Object.entries(views)]) };
