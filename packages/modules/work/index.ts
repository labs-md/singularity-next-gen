import { defineModule, type Projection } from "@singularity/kernel";
import { object, record, string } from "../schema";

type State = "proposed" | "confirmed" | "started" | "done" | "rejected" | "cancelled";
interface Assignment {
  id: string;
  task: string;
  assignee: string;
  state: State;
  proof?: string;
}
interface Task {
  id: string;
  definitionOfDone: string;
  intent: { id: string; v: number };
  proofs: string[];
}

const taskInput = object({ id: string, definitionOfDone: string });
const proposal = object({ id: string, task: string, assignee: string });
const idOnly = object({ id: string });
const completion = object({ id: string, proof: string });
const tasks: Projection<Map<string, Task>> = {
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "task.created") {
      const data = event.data as Pick<Task, "id" | "definitionOfDone">;
      return new Map(state).set(data.id, { ...data, intent: event.intent!, proofs: [] });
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
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "assignment.proposed") {
      const data = event.data as Pick<Assignment, "id" | "task" | "assignee">;
      return new Map(state).set(data.id, { ...data, state: "proposed" });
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

function transition(type: string, ...from: State[]) {
  return {
    schema: idOnly,
    decide({ assignments }: { assignments: Map<string, Assignment> }, { input }: { input: { id: string } }) {
      const current = assignments.get(input.id);
      if (!current || !from.includes(current.state)) return { refusal: "Invalid assignment transition." };
      return record(type, "assignment:" + input.id, input);
    },
  };
}

export const work = defineModule({
  name: "work",
  projections: { tasks, assignments, activeIdentities },
  events: {
    "task.created": { v: 1, schema: taskInput }, "task.proved": { v: 1, schema: completion },
    "assignment.proposed": { v: 1, schema: proposal }, "assignment.completed": { v: 1, schema: completion },
    "assignment.confirmed": { v: 1, schema: idOnly }, "assignment.started": { v: 1, schema: idOnly },
    "assignment.rejected": { v: 1, schema: idOnly }, "assignment.cancelled": { v: 1, schema: idOnly },
  },
  commands: {
    "task.create": { schema: taskInput, decide({ tasks }, { input }) {
      if (!input.id.trim() || !input.definitionOfDone.trim()) return { refusal: "Expected a task id and definition of done." };
      if (tasks.has(input.id)) return { refusal: "Task already exists." };
      return record("task.created", "task:" + input.id, input);
    } },
    "assignment.propose": { schema: proposal, decide({ tasks, assignments, activeIdentities }, { input }) {
      if (!input.id.trim() || assignments.has(input.id)) return { refusal: "Expected a new assignment id." };
      if (!tasks.has(input.task)) return { refusal: "Unknown task." };
      if (!activeIdentities.has(input.assignee)) return { refusal: "Expected an active assignee." };
      return record("assignment.proposed", "assignment:" + input.id, input);
    } },
    "assignment.confirm": transition("assignment.confirmed", "proposed"),
    "assignment.start": transition("assignment.started", "confirmed"),
    "assignment.reject": transition("assignment.rejected", "proposed"),
    "assignment.cancel": transition("assignment.cancelled", "proposed", "confirmed", "started"),
    "assignment.complete": { schema: completion, decide({ assignments }, { input }) {
      const assignment = assignments.get(input.id);
      if (assignment?.state !== "started") return { refusal: "Expected a started assignment." };
      if (!input.proof.trim()) return { refusal: "Expected proof of completion." };
      return { events: [
        { type: "assignment.completed", v: 1, stream: "assignment:" + input.id, data: input },
        { type: "task.proved", v: 1, stream: "task:" + assignment.task, data: { id: assignment.task, proof: input.proof } },
      ] };
    } },
  },
});
