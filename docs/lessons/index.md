# Lessons index

`docs/LESSONS.md` is the record. Add one line there after a miss: what happened, and the rule that prevents it. The lines are not split by area, because they were written as one list and a later reader needs that order.

Decisions that are already made live in `docs/decisions/`. Product principles P1–P27 live in `docs/product/principles.md`.

When a lesson names a layer, start from that folder's `AGENTS.md`:

| If the miss was about | Read |
| --- | --- |
| A tool contract or a tool result | `packages/agent/tools` and `docs/operations.md` |
| A vendor call | `packages/providers` |
| A screen | `apps/web` or `apps/mobile` |
| A business write | `packages/domain` |
| A journey or a gate | `infra/acceptance` |
