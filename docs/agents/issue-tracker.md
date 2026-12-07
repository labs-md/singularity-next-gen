# Issue tracker

Issues and the roadmap live in this repository's GitHub issues. Use the `gh` CLI.

## The roadmap

The roadmap is a map of decisions, following the wayfinder method:

- **The map** is one issue labelled `wayfinder:map`. It states the destination, the decisions made so far, what is not yet specified, and what is out of scope. It is an index: each decision lives in its own ticket.
- **Decision tickets** are sub-issues of the map, labelled `wayfinder:grilling` (settled by discussion), `wayfinder:prototype` (settled by a throwaway prototype), `wayfinder:research` (facts from outside sources) or `wayfinder:task` (work that unblocks a decision).
- **Blocking** uses GitHub's native issue dependencies. A ticket is ready when all its blockers are closed and nobody is assigned.
- **Claiming:** assign yourself before starting. **Resolving:** post the answer as a comment, close the issue, and add one line to the map's "Decisions so far".

Refer to issues by their title, with the link inside it, not by a bare number.

## Implementation issues

Implementation issues come after the decisions they depend on. Each one states an **End-to-end verification** section: the exact commands, run from a clean checkout, and the observable result that counts as a pass.

## Useful commands

- Read: `gh issue view <n> --json number,title,body,labels,comments`
- Ready tickets on the map: `gh api --paginate repos/labs-md/singularity-next-gen/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`
- Claim: `gh issue edit <n> --add-assignee @me`
- Block: `gh issue edit <n> --add-blocked-by <blocker>`
