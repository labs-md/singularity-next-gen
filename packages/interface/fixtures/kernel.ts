import { openKernel } from "@singularity/kernel";
import { crm, discussion, erp, knowledge, work } from "@singularity/modules";

// Resume the sequence when a short-lived CLI process reopens the space.
export function sessionKernel(path: string) {
  const nextId = (): string => "event-" + (kernel.space.read().length + 1);
  const kernel = openKernel(path, [crm, discussion, erp, knowledge, work], {
    space: "session", spaceIdGenerator: () => "session-fixture", clock: () => new Date(0), idGenerator: nextId,
  });
  return kernel;
}
