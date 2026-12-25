# Skill Usage

Read [workflow config](workflow/config.md) before using a global `ziw-*` skill.
It includes the install and refresh command for new worker accounts.

| Task                                                             | Skill                      |
| ---------------------------------------------------------------- | -------------------------- |
| Orchestrate tracked work: select, delegate, review, update       | `ziw-orchestrate`          |
| Implement one startable issue through PR creation                | `ziw-implement`            |
| Independent PR review and main-branch drift review               | `ziw-code-review`          |
| Tracker cleanup: orphans, labels, priorities, agent-ready bodies | `ziw-triage`               |
| Turn a spec/PRD/epic into dependency-ordered tickets             | `ziw-to-issues`            |
| Shared review gate (pre-PR self-check, PR review)                | `ziw-code-review`          |
| Create a PR from the current branch                              | `ziw-pr`                   |
| Create or refresh the repo workflow config                       | `ziw-setup`                |
| Production or dev observability investigation                    | `trace-flow-observability` |

`ziw-code-review` should load `docs/agents/review-invariants.md` for the Trace Flow
invariants (streams, `waitUntil`, queue `ack`, Tinybird/Convex schema, redaction boundary,
required bindings, R2 keys) and the CodeRabbit escalation rubric.

## Runtime Locations

Codex reads shared workflows from `~/.agents/skills` and Claude from `~/.claude/skills`.
Keep project-specific skills in `.agents/skills`. Cursor workers should also read
`.cursor/rules/trace-flow.mdc` and [the remote guide](remote-cursor-agent.md).

## Status Vocabulary

Use the status meanings from `docs/agents/workflow.md` and the verified IDs in
`docs/agents/workflow/config.md`:

- `Triage`
- `Backlog`
- `Todo`
- `In Progress`
- `Blocked`
- `In Review`
- `Changes Requested`
- `Ready to Merge`
- `Done`
- `Canceled`
- `Duplicate`

When a runtime or Linear workspace lacks one of these states, use the closest configured
state only after saying which mapping is being used.
