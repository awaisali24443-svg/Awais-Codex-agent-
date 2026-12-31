---
name: flyeric0212-handoff
description: Generate or update an engineering handoff.md recording verifiable goals, progress, decisions, and next steps so another session or agent can continue the work. Use when pausing development, switching sessions, or handing off unfinished work.
license: unknown
metadata:
  status: deprecated
  superseded_by: interjc-agent-handover
  license_note: No license/provenance in source file; verify before redistribution.
---

# Handoff

Generate or update an engineering checkpoint using the template at the end of this file. Prefer the user-specified path and project conventions; when neither exists, write to `docs/requirements/{yyyyMMdd-slug}-handoff/handoff.md`.

## Workflow

1. Determine the handover scope: read the user's message, project context, project rules, and related documents.
2. If a handoff already exists, treat it as the previous checkpoint: keep still-valid information, add new progress, move completed items, and remove stale details and resolved blockers.
3. Generate a complete checkpoint strictly following the template below; never write unsupported items into Done, and explicitly mark anything speculative.
4. Keep the content concise and self-contained, and make the first Next Step directly executable by the next agent.

## Template

```markdown
# Handoff — <project/task> — <YYYY-MM-DD>

## Goal
<Verifiable goal and acceptance criteria.>

## Done
- <Completed item, with evidence: commit, file, test result, or link.>

## In progress
- <Item, current state, files touched, branch/HEAD, uncommitted changes.>

## Decisions
- <Decision, date, rationale, and what would overturn it.>

## Blockers / open questions
- <Blocker, who or what unblocks it, or "none".>

## Next steps
1. <First directly executable step, with exact path/command.>
2. <Following steps in order.>

## Verification
<Commands run and their results; what was NOT verified.>
```
