# Maintaining Agent Instructions

How shared agent instructions, skills, and local hooks are structured and updated in this repository.

## File layout

- `AGENTS.md` — top-level instructions loaded in every session. Keep it focused on repo-wide
  commands that aren't self-evident from `package.json`, approval and security boundaries,
  CI-enforced PR requirements, and high-impact cross-cutting invariants (with why).
- `CLAUDE.md` — contains only `@AGENTS.md` so Claude Code reads the same instructions without
  maintaining a copy.
- Directory-scoped `AGENTS.md` files (with a sibling `CLAUDE.md` containing `@AGENTS.md`) — hold
  subsystem-specific gotchas and test rules (for example, `apps/web/AGENTS.md` and
  `apps/desktop/AGENTS.md`).
- `docs/agents/` — durable workflow, tracker, environment, review-invariant, and navigation guides
  loaded on demand.
- `.agents/skills/` — canonical directory for both repo-local skills and centrally managed `ziw-*`
  skills.

## Managing skills with `vercel-labs/skills`

Shared `ziw-*` workflow skills are managed by `vercel-labs/skills`, configured by
`skills.config.yaml` and pinned in `skills-lock.json` (sourced from `zaks-io/skills`):

- `skills.config.yaml` pins `agents.default` (`claude-code`, `codex`, `cursor`, `antigravity`) so
  `npx skills add` and `npx skills update -p -y` write canonical copies to `.agents/skills/` and
  maintain `.claude/skills/` symlinks pointing into `.agents/skills/` without creating folders for
  unrelated agents.
- Do not hand-edit generated `ziw-*` files or add ad-hoc `.claude/skills/` symlinks outside
  `npx skills`.

## Hooks and session reloads

- Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`) share
  `scripts/agents/hook_guard.py` (tested by `scripts/agents/hook_guard_test.py`) for `PreToolUse`
  production-deploy and secret-file guards. Update the shared script rather than duplicating inline
  commands.
- Remind the user to restart their agent session after editing agent config or hooks so the
  harness reloads the changes.

## Editorial bar for `AGENTS.md`

Every line in `AGENTS.md` must earn its place:

- Include only what an agent needs before touching files to avoid silent, destructive, or
  CI-failing mistakes, and that it cannot easily infer from `package.json`, Wrangler configs, or
  adjacent source code.
- State the **why** beside each kept rule.
- Put subsystem-specific constraints in that directory's `AGENTS.md` or guide.
- Never append session logs, code inventories, or configuration copies to `AGENTS.md`.
