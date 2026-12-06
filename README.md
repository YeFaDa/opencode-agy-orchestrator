# opencode-agy-orchestrator

Antigravity-style **vertical dual-model orchestrator** plugin for OpenCode V2: strong Planner brain + fast Executor hands in the **same session** with zero context loss.

## Features

- **Same-session handoff** (`ctx.session.switchModel`): `plannerModel` investigates read-only in Plan Mode and calls `exit_plan_mode({ plan })`, switching the live session to `executorModel` for the next LLM turn without spawning a separate session or losing context.
- **Interactive `/orch` menu & status modal**:
  - Bare `/orch` (or `/orch-menu`) opens an on-screen action menu to toggle orchestration, pick models, switch phases, or inspect status.
  - `/orch status` displays a detailed status modal (plus toast & synthetic context).
- **Dual-model TUI footer + two-step model/variant picker**:
  - When enabled, `prompt.footer.status` renders `[ORCH] ▸Plan:<model[:variant]> | Exec:<model[:variant]>`.
  - Clicking `Plan:` or `Exec:` (or running `/orch models`, `/orch planner`, `/orch executor`) opens OpenCode's native model selector followed by thinking/variant selection (`low` / `medium` / `high` / etc.), and persists choices to `~/.config/opencode/agy-orchestrator.json`.
- **Three safety guardrails**:
  1. Write tools (`edit`, `write`, `patch`, `delete_file`, etc.) are hidden and hard-blocked during Plan Mode.
  2. `enter_plan_mode({ report })` lets the fast Executor hand control back cleanly when blocked or needing a design decision.
  3. Automatic rollback to `plannerModel` on consecutive tool failures (`maxConsecutiveFailures`, default `2`), scheduled step reviews (`reviewEverySteps`, default `12`), or any new user prompt.
- **Coexists cleanly with `opencode-ensemble`**: `rootSessionsOnly: true` (default) skips child/subagent sessions so `/swarm` teammates keep their own assigned models.

## Installation (`~/.config/opencode/opencode.json` & `cli.json`)

Add to `plugins` in `opencode.json`:

```json
{
  "package": "opencode-agy-orchestrator",
  "options": {
    "enabledByDefault": false,
    "maxConsecutiveFailures": 2,
    "reviewEverySteps": 12,
    "rootSessionsOnly": true
  }
}
```

And in `cli.json` (for the TUI footer & interactive dialogs):

```json
{
  "package": "opencode-agy-orchestrator"
}
```

*(For local development, point `"package"` to your local clone path.)*

## Commands

Typing `/orch` in OpenCode shows all available commands in the slash autocomplete popup:

- `/orch-on` / `/orch-off` — enable or disable orchestration for the current session
- `/orch-models` — interactively pick both Planner & Executor models (and thinking variants), or pass `<planner> <executor>`
- `/orch-planner` / `/orch-executor` — interactively pick one model (or pass `<provider/model[:variant]>`)
- `/orch-status` (or bare `/orch`) — show detailed status modal (active phase, configured/observed models, switch count)
- `/orch-menu` — open the interactive control menu
- `/orch <goal>` — enable Plan Mode and start an orchestrated task

## Development & Testing

```bash
bun install
bun test
bun run test:tui
bun run typecheck
bun run build
```
