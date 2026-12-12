# Goal: advance Agent Conversation Analytics (`P0`–`P7`)

The **skill does the work**; the **goal just loops it**. Each turn the
[`agent-analytics-driver`](./SKILL.md) skill completes one safe unit of work from the Production
Board in `docs/guides/agent-conversation-analytics/ROADMAP.md` and reprints the board; the `/goal`
evaluator reads that board and decides whether to fire again. Paste the block below into Claude
Code (or `claude -p`).

## The goal

```text
/goal Advance the Agent Conversation Analytics Production Board (P0-P7) in
docs/guides/agent-conversation-analytics/ROADMAP.md by running the agent-analytics-driver skill
each turn. Done when every headless/code-verifiable slice is implemented, verified, reviewed, and
handed off in a green PR to main (never self-merge). Stop early and hand back if the skill reports
a ⛔ blocker, hits a decision the ADRs can't answer, needs manual production/GUI verification, or
makes no progress across 6 turns; in any case stop after 150 turns.
```

## Before firing

- Start on a feature branch cut off `main` (never work directly on `main`).
- Confirm `tb workspace current` returns `trace_flow_dev` (never prod) before any live Tinybird
  check.
- Use `ziw-code-review` with `docs/agents/review-invariants.md` for the pre-PR review gate.
  CodeRabbit is on-demand only when a slice hits the escalation rubric; confirm auth with
  `coderabbit auth status` first if needed.
- Effort: use the strongest available reasoning setting for broad Agent Conversation Analytics work.

## Why the goal stays this short

`/goal` is a Stop-hook: it can only allow a stop or force a continue, judging from the transcript.
So the condition carries two things: the done-check (headless milestones handed off cleanly) and
the off-switch (blocker / manual verification / stall / turn cap). Without the off-switch a blocked
agent gets force-looped until its context dies. Everything about _how_ to work (safety rules,
verify matrix, PR discipline) lives in [`SKILL.md`](./SKILL.md).
