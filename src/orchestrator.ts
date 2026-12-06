import {
  formatModelRef,
  getDefaultStatePath,
  loadConfig,
  type ModelRef,
  type OrchestratorConfig,
  parseModelRef,
  readSavedModels,
  sameModelRef,
  writeSavedModels,
} from "./config"
import {
  buildExecuteModeSystemPrompt,
  buildPlanModeSystemPrompt,
  formatStatusReport,
} from "./prompts"
import { OrchestratorRpc } from "./rpc"
import { OrchestratorStore, type SessionOrchestratorState } from "./state"

/** Minimal structural subset of V2 `ctx` needed by the orchestrator (mock-friendly). */
export interface V2OrchestratorContext {
  readonly options?: Record<string, unknown>
  readonly session: {
    get(input: { sessionID: string }): Promise<{
      id?: string
      parentID?: string | null
      model?: { providerID?: string; id?: string; modelID?: string; variant?: string }
    }>
    prompt(input: Record<string, unknown>): Promise<unknown>
    synthetic(input: Record<string, unknown>): Promise<unknown>
    switchModel(input: { sessionID: string; model: ModelRef }): Promise<unknown>
    hook(name: string, cb: (event: never) => unknown): Promise<{ dispose(): Promise<void> }>
  }
  readonly tool: {
    transform(
      cb: (editor: {
        add(def: {
          name: string
          description: string
          input: Record<string, unknown>
          execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>
        }): void
      }) => void,
    ): Promise<{ dispose(): Promise<void> }>
    hook(name: string, cb: (event: never) => unknown): Promise<{ dispose(): Promise<void> }>
  }
  readonly command: {
    transform(
      cb: (editor: {
        add(def: {
          name: string
          description: string
          execute: (input: {
            sessionID: string
            prompt: {
              readonly text: string
              readonly files?: ReadonlyArray<unknown>
              readonly agents?: ReadonlyArray<unknown>
              readonly skills?: ReadonlyArray<unknown>
            }
            delivery: "steer" | "queue"
          }) => Promise<void>
        }): void
      }) => void,
    ): Promise<{ dispose(): Promise<void> }>
  }
  readonly rpc?: {
    register(
      definition: unknown,
      handlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>,
    ): Promise<{
      dispose?: () => Promise<void>
      events: { emit(name: string, data: unknown): Promise<unknown> }
    }>
  }
  readonly catalog?: {
    model: {
      list(input?: Record<string, unknown>): Promise<{
        data: ReadonlyArray<{
          providerID: string
          id: string
          name?: string
          enabled?: boolean
          variants?: ReadonlyArray<string | { id?: string }>
        }>
      }>
      default?(input?: Record<string, unknown>): Promise<{
        data?: { providerID?: string; id?: string; modelID?: string; variant?: string } | null
        providerID?: string
        id?: string
        modelID?: string
      }>
    }
  }
}

/** Live handle returned by {@link setupOrchestrator}. */
export interface OrchestratorHandle {
  readonly config: OrchestratorConfig
  readonly store: OrchestratorStore
  dispose(): Promise<void>
}

const PLAN_ONLY_TOOL = "exit_plan_mode"
const EXEC_ONLY_TOOL = "enter_plan_mode"

/** Extract deduplicated variant IDs from V2 `ModelVariant[]` or `string[]`. */
function extractVariantIds(variants: unknown): string[] {
  if (!Array.isArray(variants)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of variants) {
    const id =
      typeof item === "string"
        ? item.trim()
        : item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
          ? ((item as { id: string }).id).trim()
          : ""
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/** Normalize an incoming model object from `session.hook("context")`. */
function readModelRef(raw: unknown): ModelRef | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.providerID !== "string" || typeof rec.id !== "string") return undefined
  return {
    providerID: rec.providerID,
    id: rec.id,
    ...(typeof rec.variant === "string" && rec.variant.length > 0 ? { variant: rec.variant } : {}),
  }
}

/** Extract a concise error message from an `execute.after` error payload. */
function formatToolError(error: unknown): string {
  if (!error || typeof error !== "object") return String(error ?? "unknown error")
  const rec = error as Record<string, unknown>
  if (typeof rec.message === "string") return rec.message
  return JSON.stringify(error)
}

/** Options for {@link setupOrchestrator}. */
export interface SetupOrchestratorOptions {
  /** Path for persisting interactive model selections, or `null` to disable persistence. */
  stateFilePath?: string | null
}

/**
 * Initialize the vertical dual-model orchestrator on an OpenCode V2 context.
 *
 * Implements Antigravity-style intra-session handoff:
 * - User prompts enter read-only Plan Mode on `plannerModel`.
 * - `exit_plan_mode` switches the session to `executorModel` and injects the plan.
 * - `enter_plan_mode`, consecutive tool failures, scheduled step reviews, or new user
 *   prompts return control to `plannerModel` for review.
 */
export async function setupOrchestrator(
  ctx: V2OrchestratorContext,
  options: SetupOrchestratorOptions = {},
): Promise<OrchestratorHandle> {
  const stateFilePath =
    options.stateFilePath === undefined ? getDefaultStatePath() : options.stateFilePath
  const savedModels = readSavedModels(stateFilePath)
  const config = loadConfig(ctx.options, process.env, savedModels)
  const store = new OrchestratorStore(config)
  const disposables: Array<{ dispose(): Promise<void> }> = []

  const emitState = async (state: SessionOrchestratorState): Promise<void> => {
    if (!rpcReg) return
    const activeModel = state.phase === "plan" ? state.plannerModel : state.executorModel
    await rpcReg.events
      .emit("state", {
        sessionID: state.sessionID,
        enabled: state.enabled,
        phase: state.phase,
        planner: formatModelRef(state.plannerModel),
        executor: formatModelRef(state.executorModel),
        model: formatModelRef(activeModel ?? state.lastObservedModel),
      })
      .catch(() => undefined)
  }

  const emitNotice = async (
    title: string,
    message: string,
    variant: "info" | "success" | "warning" | "error",
  ): Promise<void> => {
    if (!rpcReg) return
    await rpcReg.events.emit("notice", { title, message, variant }).catch(() => undefined)
  }

  const emitPick = async (
    sessionID: string,
    target: "menu" | "status" | "both" | "planner" | "executor",
  ): Promise<void> => {
    if (!rpcReg) return
    await rpcReg.events.emit("pick", { sessionID, target }).catch(() => undefined)
  }

  const ensureDefaultPlanner = async (
    sessionID: string,
    state: SessionOrchestratorState,
  ): Promise<void> => {
    if (state.plannerModel) return
    try {
      const info = await ctx.session.get({ sessionID })
      const sm = info?.model
      const smId = sm?.id ?? sm?.modelID
      if (sm?.providerID && smId) {
        state.plannerModel = {
          providerID: sm.providerID,
          id: smId,
          ...(typeof sm.variant === "string" && sm.variant.length > 0
            ? { variant: sm.variant }
            : {}),
        }
        return
      }
    } catch {
      // Ignore session.get errors and fall back.
    }
    if (state.lastObservedModel) {
      state.plannerModel = state.lastObservedModel
      return
    }
    try {
      const def = await ctx.catalog?.model.default?.({})
      const d = def?.data ?? def
      const modelId = d?.id ?? d?.modelID
      if (d?.providerID && modelId) {
        state.plannerModel = { providerID: d.providerID, id: modelId }
      }
    } catch {
      // Ignore catalog default lookup errors.
    }
  }

  const isSkippedSession = async (sessionID: string): Promise<boolean> => {
    if (!config.rootSessionsOnly || !sessionID) return false
    const cached = store.getSubagent(sessionID)
    if (cached !== undefined) return cached
    try {
      const info = await ctx.session.get({ sessionID })
      const isChild = Boolean(info?.parentID)
      store.setSubagent(sessionID, isChild)
      return isChild
    } catch {
      return false
    }
  }

  const switchSessionModel = async (
    state: SessionOrchestratorState,
    target: ModelRef | undefined,
  ): Promise<void> => {
    if (!target) {
      await emitState(state)
      return
    }
    if (sameModelRef(state.lastSwitchedModel, target) && sameModelRef(state.lastObservedModel, target)) {
      await emitState(state)
      return
    }
    await ctx.session.switchModel({ sessionID: state.sessionID, model: target })
    state.switchCount += 1
    state.lastSwitchedModel = target
    await emitState(state)
  }

  const rpcReg = ctx.rpc
    ? await ctx.rpc.register(OrchestratorRpc, {
        status: async (rawInput) => {
          const input = rawInput as { sessionID?: string }
          const sessionID = input.sessionID ?? ""
          const state = store.getOrCreate(sessionID)
          return {
            enabled: state.enabled,
            phase: state.phase,
            planner: formatModelRef(state.plannerModel),
            executor: formatModelRef(state.executorModel),
            lastObserved: formatModelRef(state.lastObservedModel),
            switchCount: state.switchCount,
            modelMismatch: state.modelMismatch,
            report: formatStatusReport(state, config),
          }
        },
        listModels: async () => {
          const response = await ctx.catalog?.model.list({})
          const rows = (response?.data ?? [])
            .filter((m) => m.enabled !== false)
            .map((m) => ({
              ref: `${m.providerID}/${m.id}`,
              providerID: m.providerID,
              id: m.id,
              name: m.name ?? m.id,
              variants: extractVariantIds(m.variants),
            }))
            .sort((a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name))
          return { models: rows }
        },
        setModels: async (rawInput) => {
          const input = rawInput as {
            sessionID?: string
            planner?: string
            executor?: string
            enable?: boolean
            phase?: string
          }
          const sessionID = input.sessionID ?? ""
          const state = store.getOrCreate(sessionID)
          let modelsChanged = false
          if (typeof input.planner === "string" && input.planner.trim().length > 0) {
            state.plannerModel = parseModelRef(input.planner)
            modelsChanged = true
          }
          if (typeof input.executor === "string" && input.executor.trim().length > 0) {
            state.executorModel = parseModelRef(input.executor)
            modelsChanged = true
          }
          if (input.enable === true) {
            state.enabled = true
            state.consecutiveFailures = 0
            state.executionSteps = 0
            await ensureDefaultPlanner(sessionID, state)
          } else if (input.enable === false) {
            const restore = state.phase === "execute" ? state.plannerModel : undefined
            state.enabled = false
            state.phase = "plan"
            state.pendingReviewReason = undefined
            state.pendingReviewNote = undefined
            state.consecutiveFailures = 0
            state.executionSteps = 0
            await switchSessionModel(state, restore)
          }
          if (input.phase === "plan" || input.phase === "execute") {
            state.phase = input.phase
            state.consecutiveFailures = 0
            state.executionSteps = 0
            if (input.phase === "plan") {
              state.pendingReviewReason = undefined
              state.pendingReviewNote = undefined
            }
          }
          state.modelMismatch = false
          if (modelsChanged) {
            writeSavedModels(stateFilePath, {
              planner: state.plannerModel,
              executor: state.executorModel,
            })
          }
          if (state.enabled) {
            const target = state.phase === "plan" ? state.plannerModel : state.executorModel
            await switchSessionModel(state, target)
          } else {
            await emitState(state)
          }
          if (input.enable === false) {
            await emitNotice("AGY Orchestrator", "Disabled.", "info")
          } else {
            await emitNotice(
              "AGY Orchestrator",
              `${state.enabled ? state.phase.toUpperCase() : "OFF"} | Plan=${formatModelRef(state.plannerModel)} | Exec=${formatModelRef(state.executorModel)}`,
              "success",
            )
          }
          return {
            enabled: state.enabled,
            phase: state.phase,
            planner: formatModelRef(state.plannerModel),
            executor: formatModelRef(state.executorModel),
          }
        },
      })
    : undefined

  const postSynthetic = async (sessionID: string, text: string): Promise<void> => {
    await ctx.session.synthetic({
      sessionID,
      text,
      resume: false,
      metadata: { orchestratorNotice: true },
    })
  }

  // 1. User prompt hook: return to Plan Mode + Planner model on every new user turn
  disposables.push(
    await ctx.session.hook("prompt", async (raw) => {
      const event = raw as unknown as {
        sessionID: string
        metadata?: Record<string, unknown>
      }
      if (!event.sessionID) return
      if (event.metadata?.orchestratorHandoff === true) return
      if (await isSkippedSession(event.sessionID)) return

      const state = store.getOrCreate(event.sessionID)
      if (!state.enabled) return

      if (state.phase === "execute") {
        state.phase = "plan"
        state.pendingReviewReason = "user_interrupted"
        state.pendingReviewNote =
          "The user sent a new message while execution was active. Review what was done so far before continuing."
        state.consecutiveFailures = 0
        state.executionSteps = 0
      } else {
        // New top-level user prompt while already in Plan Mode starts fresh.
        state.pendingReviewReason = undefined
        state.pendingReviewNote = undefined
      }

      if (state.plannerModel) {
        await switchSessionModel(state, state.plannerModel)
      } else {
        await emitState(state)
      }
    }),
  )

  // 2. Context hook: observe actual model, inject phase prompt, and filter phase-gated tools
  disposables.push(
    await ctx.session.hook("context", async (raw) => {
      const event = raw as unknown as {
        sessionID: string
        model?: unknown
        system: Array<{ type: string; text: string }>
        tools: Record<string, unknown>
      }
      if (!event.sessionID) return
      const skipped = await isSkippedSession(event.sessionID)
      const state = store.getOrCreate(event.sessionID)

      if (skipped || !state.enabled) {
        delete event.tools[PLAN_ONLY_TOOL]
        delete event.tools[EXEC_ONLY_TOOL]
        return
      }

      const observed = readModelRef(event.model)
      if (observed) {
        store.recordObservedModel(state, observed)
      }

      if (state.phase === "plan") {
        event.system.push({ type: "text", text: buildPlanModeSystemPrompt(state) })
        delete event.tools[EXEC_ONLY_TOOL]
        for (const toolName of Object.keys(event.tools)) {
          if (config.writeTools.has(toolName.toLowerCase())) {
            delete event.tools[toolName]
          }
        }
      } else {
        event.system.push({ type: "text", text: buildExecuteModeSystemPrompt(state) })
        delete event.tools[PLAN_ONLY_TOOL]
      }
    }),
  )

  // 3. Tool execute.before: hard-block write tools in Plan Mode & mismatched handoff calls
  disposables.push(
    await ctx.tool.hook("execute.before", async (raw) => {
      const event = raw as unknown as {
        sessionID: string
        tool: string
      }
      if (!event.sessionID) return
      if (await isSkippedSession(event.sessionID)) return
      const state = store.getOrCreate(event.sessionID)
      if (!state.enabled) return

      if (state.phase === "plan") {
        if (config.writeTools.has(event.tool.toLowerCase())) {
          throw new Error(
            `Tool "${event.tool}" is disabled in Plan Mode. Finish investigating read-only and call ${PLAN_ONLY_TOOL} with your plan first.`,
          )
        }
        if (event.tool === EXEC_ONLY_TOOL) {
          throw new Error(`${EXEC_ONLY_TOOL} can only be called during Execute Mode.`)
        }
      } else if (event.tool === PLAN_ONLY_TOOL) {
        throw new Error(`${PLAN_ONLY_TOOL} can only be called during Plan Mode.`)
      }
    }),
  )

  // 4. Tool execute.after: auto-return to Planner on consecutive failures or scheduled review
  disposables.push(
    await ctx.tool.hook("execute.after", async (raw) => {
      const event = raw as unknown as {
        sessionID: string
        tool: string
        status: "completed" | "error"
        error?: unknown
      }
      if (!event.sessionID || event.tool === EXEC_ONLY_TOOL || event.tool === PLAN_ONLY_TOOL) return
      if (await isSkippedSession(event.sessionID)) return
      const state = store.getOrCreate(event.sessionID)
      if (!state.enabled || state.phase !== "execute") return

      state.executionSteps += 1

      if (event.status === "error") {
        state.consecutiveFailures += 1
        if (state.consecutiveFailures >= config.maxConsecutiveFailures) {
          state.phase = "plan"
          state.pendingReviewReason = "consecutive_failures"
          state.pendingReviewNote = `Execution hit ${state.consecutiveFailures} consecutive tool errors. Last failure (${event.tool}): ${formatToolError(event.error)}`
          state.consecutiveFailures = 0
          state.executionSteps = 0
          await switchSessionModel(state, state.plannerModel)
          console.info(`[agy-orchestrator] auto_return reason=consecutive_failures session=${event.sessionID} planner=${formatModelRef(state.plannerModel)}`)
          await emitNotice(
            "AGY Orchestrator",
            "Auto-returned to Planner after consecutive tool failures.",
            "warning",
          )
        }
        return
      }

      state.consecutiveFailures = 0
      if (config.reviewEverySteps > 0 && state.executionSteps >= config.reviewEverySteps) {
        state.phase = "plan"
        state.pendingReviewReason = "scheduled_review"
        state.pendingReviewNote = `Scheduled plan review after ${state.executionSteps} execution steps.`
        state.executionSteps = 0
        await switchSessionModel(state, state.plannerModel)
        await emitNotice(
          "AGY Orchestrator",
          "Scheduled plan review — handed back to Planner.",
          "info",
        )
      }
    }),
  )

  // 5. Register the two handoff tools: exit_plan_mode & enter_plan_mode
  disposables.push(
    await ctx.tool.transform((editor) => {
      editor.add({
        name: PLAN_ONLY_TOOL,
        description:
          "Exit read-only Plan Mode and hand execution of the concrete plan over to the fast Executor model in this same session.",
        input: {
          type: "object",
          properties: {
            plan: {
              type: "string",
              description:
                "Exact step-by-step plan naming target files, symbols, edits, verification commands, and Re-plan if triggers.",
            },
          },
          required: ["plan"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          if (await isSkippedSession(context.sessionID)) {
            throw new Error("Orchestrator handoff tools are disabled in subagent sessions.")
          }
          const state = store.getOrCreate(context.sessionID)
          if (!state.enabled) {
            throw new Error("AGY Orchestrator is not enabled in this session. Run /orch on first.")
          }
          if (state.phase !== "plan") {
            throw new Error("Session is already in Execute Mode.")
          }
          if (!state.executorModel) {
            await emitNotice(
              "AGY Orchestrator",
              "No executor model configured. Click Exec:unset or run /orch models.",
              "warning",
            )
            throw new Error(
              "No executor model configured. Run `/orch models <planner> <executor>` or set `options.executor` first.",
            )
          }

          const { plan } = rawInput as { plan?: string }
          const trimmedPlan = typeof plan === "string" ? plan.trim() : ""
          if (!trimmedPlan) {
            throw new Error("`plan` must be a non-empty string.")
          }

          state.currentPlan = trimmedPlan
          state.phase = "execute"
          state.pendingReviewReason = undefined
          state.pendingReviewNote = undefined
          state.consecutiveFailures = 0
          state.executionSteps = 0

          await switchSessionModel(state, state.executorModel)
          console.info(`[agy-orchestrator] exit_plan_mode session=${context.sessionID} executor=${formatModelRef(state.executorModel)}`)
          await emitNotice(
            "AGY Orchestrator",
            `Switched to Executor (${formatModelRef(state.executorModel)})`,
            "success",
          )

          return {
            content: [
              `Switched to Execute Mode on ${formatModelRef(state.executorModel)}.`,
              "Carry out this plan in order and verify every specified check:",
              "<plan>",
              trimmedPlan,
              "</plan>",
            ].join("\n"),
          }
        },
      })

      editor.add({
        name: EXEC_ONLY_TOOL,
        description:
          "Pause execution and hand control back to the Planner model for review or re-planning when blocked, after 2 failed attempts, or when an unmade decision is needed.",
        input: {
          type: "object",
          properties: {
            report: {
              type: "string",
              description:
                "Concise status report: what is done, what was verified, what failed or needs a decision, and what remains.",
            },
          },
          required: ["report"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          if (await isSkippedSession(context.sessionID)) {
            throw new Error("Orchestrator handoff tools are disabled in subagent sessions.")
          }
          const state = store.getOrCreate(context.sessionID)
          if (!state.enabled) {
            throw new Error("AGY Orchestrator is not enabled in this session.")
          }
          if (state.phase !== "execute") {
            throw new Error("Session is already in Plan Mode.")
          }

          const { report } = rawInput as { report?: string }
          const trimmedReport = typeof report === "string" ? report.trim() : ""
          if (!trimmedReport) {
            throw new Error("`report` must be a non-empty string.")
          }

          state.phase = "plan"
          state.pendingReviewReason = "executor_requested"
          state.pendingReviewNote = trimmedReport
          state.consecutiveFailures = 0
          state.executionSteps = 0

          await switchSessionModel(state, state.plannerModel)
          console.info(`[agy-orchestrator] enter_plan_mode session=${context.sessionID} planner=${formatModelRef(state.plannerModel)}`)
          await emitNotice(
            "AGY Orchestrator",
            `Handed back to Planner (${formatModelRef(state.plannerModel)})`,
            "info",
          )

          return {
            content: [
              `Returned to Plan Mode on ${formatModelRef(state.plannerModel)}.`,
              "Review the execution report and decide how to proceed:",
              "<report>",
              trimmedReport,
              "</report>",
            ].join("\n"),
          }
        },
      })
    }),
  )

  // 6. Register `/orch` and `/orch-*` slash commands so typing `/orch` shows autocomplete suggestions
  const runOrchCommand = async (
    input: {
      sessionID: string
      prompt: {
        readonly text: string
        readonly files?: ReadonlyArray<unknown>
        readonly agents?: ReadonlyArray<unknown>
        readonly skills?: ReadonlyArray<unknown>
      }
      delivery: "steer" | "queue"
    },
    forcedSub?: string,
  ): Promise<void> => {
    if (await isSkippedSession(input.sessionID)) {
      throw new Error("Cannot run /orch inside a subagent session. Switch to the root session.")
    }
    const state = store.getOrCreate(input.sessionID)
    const rawText = input.prompt.text.trim().replace(/^\/orch(?:-[a-z]+)?\b\s*/i, "")
    const tokens = rawText.length > 0 ? rawText.split(/\s+/) : []
    const sub = forcedSub ?? (rawText.length === 0 ? "status" : (tokens[0] ?? "").toLowerCase())
    const args = forcedSub ? tokens : tokens.slice(1)
    console.info(`[agy-orchestrator] /orch session=${input.sessionID} sub=${sub}`)

    if (sub === "menu") {
      if (rpcReg) {
        await emitPick(input.sessionID, "menu")
      } else {
        await postSynthetic(input.sessionID, formatStatusReport(state, config))
      }
      return
    }

    if (sub === "status") {
      const report = formatStatusReport(state, config)
      await postSynthetic(input.sessionID, report)
      await emitPick(input.sessionID, "status")
      await emitNotice(
        "AGY Orchestrator",
        `${state.enabled ? state.phase.toUpperCase() : "OFF"} | Plan=${formatModelRef(state.plannerModel)} | Exec=${formatModelRef(state.executorModel)}`,
        "info",
      )
      return
    }

    if (sub === "on") {
      state.enabled = true
      state.phase = "plan"
      state.consecutiveFailures = 0
      state.executionSteps = 0
      await ensureDefaultPlanner(input.sessionID, state)
      await switchSessionModel(state, state.plannerModel)
      await postSynthetic(input.sessionID, formatStatusReport(state, config))
      await emitNotice(
        "AGY Orchestrator",
        `Enabled (Plan=${formatModelRef(state.plannerModel)}, Exec=${formatModelRef(state.executorModel)})`,
        "success",
      )
      return
    }

    if (sub === "off") {
      state.enabled = false
      const restore = state.phase === "execute" ? state.plannerModel : undefined
      state.phase = "plan"
      state.pendingReviewReason = undefined
      state.pendingReviewNote = undefined
      await switchSessionModel(state, restore)
      await emitState(state)
      await postSynthetic(input.sessionID, formatStatusReport(state, config))
      await emitNotice("AGY Orchestrator", "Disabled.", "info")
      return
    }

    if (sub === "pick") {
      await emitPick(input.sessionID, "both")
      return
    }

    if (sub === "models") {
      if (args.length === 0) {
        if (rpcReg) {
          await emitPick(input.sessionID, "both")
        } else {
          await postSynthetic(
            input.sessionID,
            "Usage: /orch-models <provider/planner-model> <provider/executor-model>",
          )
        }
        return
      }
      if (args.length < 2) {
        throw new Error("Usage: /orch-models <provider/planner-model> <provider/executor-model>")
      }
      state.plannerModel = parseModelRef(args[0]!)
      state.executorModel = parseModelRef(args[1]!)
      state.modelMismatch = false
      writeSavedModels(stateFilePath, {
        planner: state.plannerModel,
        executor: state.executorModel,
      })
      if (state.enabled) {
        const target = state.phase === "plan" ? state.plannerModel : state.executorModel
        await switchSessionModel(state, target)
      } else {
        await emitState(state)
      }
      await postSynthetic(input.sessionID, formatStatusReport(state, config))
      await emitNotice(
        "AGY Orchestrator",
        `Models updated: plan=${formatModelRef(state.plannerModel)}, exec=${formatModelRef(state.executorModel)}`,
        "success",
      )
      return
    }

    if (sub === "planner" || sub === "executor") {
      if (args.length === 0) {
        if (rpcReg) {
          await emitPick(input.sessionID, sub)
        } else {
          await postSynthetic(input.sessionID, `Usage: /orch-${sub} <provider/model>`)
        }
        return
      }
      const parsed = parseModelRef(args[0]!)
      if (sub === "planner") state.plannerModel = parsed
      else state.executorModel = parsed
      writeSavedModels(stateFilePath, {
        planner: state.plannerModel,
        executor: state.executorModel,
      })
      if (
        state.enabled &&
        ((sub === "planner" && state.phase === "plan") ||
          (sub === "executor" && state.phase === "execute"))
      ) {
        await switchSessionModel(state, parsed)
      } else {
        await emitState(state)
      }
      await postSynthetic(input.sessionID, formatStatusReport(state, config))
      return
    }

    if (sub === "plan" || sub === "exec") {
      state.enabled = true
      state.phase = sub === "plan" ? "plan" : "execute"
      const target = state.phase === "plan" ? state.plannerModel : state.executorModel
      await switchSessionModel(state, target)
      await postSynthetic(input.sessionID, formatStatusReport(state, config))
      return
    }

    // Otherwise treat `/orch <goal>` as a direct orchestrated task kickoff.
    state.enabled = true
    state.phase = "plan"
    state.consecutiveFailures = 0
    state.executionSteps = 0
    await ensureDefaultPlanner(input.sessionID, state)
    await switchSessionModel(state, state.plannerModel)

    const payload: Record<string, unknown> = {
      sessionID: input.sessionID,
      text: rawText,
      delivery: input.delivery,
    }
    if (input.prompt.files && input.prompt.files.length > 0) payload.files = input.prompt.files
    if (input.prompt.agents && input.prompt.agents.length > 0) payload.agents = input.prompt.agents
    if (input.prompt.skills && input.prompt.skills.length > 0) payload.skills = input.prompt.skills
    await ctx.session.prompt(payload)
  }

  disposables.push(
    await ctx.command.transform((editor) => {
      editor.add({
        name: "orch",
        description: "Start an orchestrated task (/orch <goal>) or show status",
        execute: (input) => runOrchCommand(input),
      })
      editor.add({
        name: "orch-on",
        description: "Enable dual-model Orchestrator (Plan -> Execute)",
        execute: (input) => runOrchCommand(input, "on"),
      })
      editor.add({
        name: "orch-off",
        description: "Disable dual-model Orchestrator",
        execute: (input) => runOrchCommand(input, "off"),
      })
      editor.add({
        name: "orch-models",
        description: "Pick Planner & Executor models (or pass <planner> <executor>)",
        execute: (input) => runOrchCommand(input, "models"),
      })
      editor.add({
        name: "orch-planner",
        description: "Pick Planner model (strong brain)",
        execute: (input) => runOrchCommand(input, "planner"),
      })
      editor.add({
        name: "orch-executor",
        description: "Pick Executor model (fast hands)",
        execute: (input) => runOrchCommand(input, "executor"),
      })
      editor.add({
        name: "orch-status",
        description: "Show Orchestrator status & observed models",
        execute: (input) => runOrchCommand(input, "status"),
      })
      editor.add({
        name: "orch-menu",
        description: "Open interactive Orchestrator control menu",
        execute: (input) => runOrchCommand(input, "menu"),
      })
    }),
  )

  return {
    config,
    store,
    dispose: async () => {
      await Promise.all(disposables.map((d) => d.dispose().catch(() => undefined)))
      if (rpcReg?.dispose) {
        await rpcReg.dispose().catch(() => undefined)
      }
    },
  }
}
