import { formatModelRef, type OrchestratorConfig } from "./config"
import type { SessionOrchestratorState } from "./state"

/** Build the system prompt injected during Plan Mode (read-only Planner). */
export function buildPlanModeSystemPrompt(state: SessionOrchestratorState): string {
  const parts: string[] = [
    `<orchestrator_plan_mode executor="${formatModelRef(state.executorModel)}">`,
    "You are the planning model in a two-model vertical orchestrator. Plan mode is active (write tools are disabled).",
    "",
    "Match planning depth to the request:",
    "- Pure questions or explanations: answer directly in text and stay in plan mode.",
    "- Small, obvious follow-ups (e.g. re-running checks or trivial tweaks): skip deep research and hand off immediately with a 1-2 sentence plan via exit_plan_mode.",
    "- Multi-file or non-trivial tasks: investigate read-only first, settle all ambiguities, write an exact step-by-step plan naming target files, symbols, concrete edits, verification commands, and a short `Re-plan if:` list, then call exit_plan_mode.",
    "",
    "When writing a plan, be concrete enough that the faster execution model never has to guess or ask follow-up questions.",
    "</orchestrator_plan_mode>",
  ]

  if (state.pendingReviewReason) {
    parts.push(
      "",
      `<plan_review reason="${state.pendingReviewReason}">`,
      "Execution paused and returned to you for review. Inspect what the execution model already completed, decide the next adjustment, and either answer the user or call exit_plan_mode with an updated continuation plan (do not redo completed work).",
      ...(state.pendingReviewNote ? [`Report:\n${state.pendingReviewNote}`] : []),
      "</plan_review>",
    )
  }

  return parts.join("\n")
}

/** Build the system prompt injected during Execute Mode (fast Executor). */
export function buildExecuteModeSystemPrompt(state: SessionOrchestratorState): string {
  return [
    `<orchestrator_execute_mode planner="${formatModelRef(state.plannerModel)}">`,
    "Plan mode is off: you are the execution model. Carry out the plan below in order, verify each check it specifies, and report exact observed outputs.",
    "",
    "Rules:",
    "- Handle small deviations (moved paths, missing imports, single-test retries) yourself without re-planning.",
    "- Hand back immediately via enter_plan_mode({ report }) — do not improvise a third workaround — if:",
    "  1. Any verification step fails twice;",
    "  2. Something the plan assumed is missing or behaves differently;",
    "  3. You need a design decision the plan did not make; or",
    "  4. Any of the plan's `Re-plan if:` triggers appear.",
    "",
    "<plan>",
    state.currentPlan ?? "(No plan recorded.)",
    "</plan>",
    "</orchestrator_execute_mode>",
  ].join("\n")
}

/** Format a concise human-readable status report for `/orch status` and toggles. */
export function formatStatusReport(
  state: SessionOrchestratorState,
  config: OrchestratorConfig,
): string {
  const lines = [
    `AGY Orchestrator (${state.enabled ? "enabled" : "disabled"} | phase: ${state.phase})`,
    `- Planner model:  ${formatModelRef(state.plannerModel)}`,
    `- Executor model: ${formatModelRef(state.executorModel)}`,
    `- Last observed:  ${formatModelRef(state.lastObservedModel)} (plan=${formatModelRef(state.observedByPhase.plan)}, exec=${formatModelRef(state.observedByPhase.execute)})`,
    `- Switches: ${state.switchCount} | Exec steps: ${state.executionSteps}/${config.reviewEverySteps || "off"} | Consecutive failures: ${state.consecutiveFailures}/${config.maxConsecutiveFailures}`,
  ]
  if (state.modelMismatch) {
    lines.push(
      "- Warning: Host model differed from expected phase model on the last LLM request.",
    )
  }
  lines.push(
    "Commands: /orch-on | /orch-off | /orch-models | /orch-planner | /orch-executor | /orch-status | /orch-menu | /orch <goal>",
  )
  return lines.join("\n")
}
