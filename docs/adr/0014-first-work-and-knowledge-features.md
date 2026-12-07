# 0014. Build a small, chosen subset of work tracking and knowledge tools

Singularity replaces per-seat tools for coordinating work and keeping knowledge (Basecamp, Linear, Confluence, Notion) by building the features a small service business uses every day, not by cloning the products. Nobody kept a list of the features actually used (#18), so this record picks the first subset from what such a business needs, and we add or remove features as real use shows.

The test for each feature: does a team of an owner, a few staff and their agents need it every week to agree on who does what by when, prove it was done, and find how things are done? Features that serve big teams, project managers or reporting on people were left out.

## Already built

- **Work:** tasks with a definition of done; assignments that are proposed, confirmed or rejected, started and completed with proof; a task proved by its completed assignment.
- **Knowledge:** pages written in Markdown with full revision history, links between pages, read permissions by role, and claims recorded by agents.

## Build first

Work:

1. **Due dates.** A task may have a due time and a planned start. A view lists what is due soon and what is overdue.
2. **Projects.** A project groups tasks toward one intent (for example an event, a client or a month's close). Tasks belong to at most one project.
3. **Checklists.** A task may carry an ordered checklist of steps. The person doing the task ticks them off; the proof says which were done.
4. **Views.** My work (assigned to me, by due date), a project's tasks by status (open, in progress, done, cancelled) and overdue work. These are queries, readable through the one interface.

Knowledge:

5. **Page tree.** A page may have a parent, so a business keeps its pages in sections (procedures, clients, policies) and readers can browse them.
6. **Templates.** A page can be created from a template page, so standard procedures and checklists are written once and reused.
7. **Search.** Full-text search over the pages the reader is allowed to read.

Shared by both, as one standard module:

8. **Discussion.** Comments on any item, a task or a page first, with mentions of people or agents. A mention notifies through the existing subscriptions. Comments have history like everything else.
9. **Attachments by reference.** An item may point to a file kept elsewhere (for example in Google Drive) with its address and a content hash, the way purchase proof already does. Files themselves stay out of the space.

## Later, when use shows the need

Recurring tasks, labels, priorities, task dependencies, check-in questions, an announcements board, page owners and review dates, client or guest access, notification digests.

## Not planned

Real-time co-editing (a revision that would overwrite a newer one is refused instead), databases and custom fields inside pages (the CRM, ERP and Work modules hold structured data), time tracking, estimates, sprints and cycles, Gantt or timeline charts, whiteboards, public page sharing.
