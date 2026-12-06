import { type ModelRef, type OrchestratorConfig, sameModelRef } from "./config"

/** Active orchestration phase within a single session. */
export type OrchestratorPhase = "plan" | "execute"

/** Reason control returned from execute phase back to plan phase. */
export type ReviewReason =
  | "executor_requested"
  | "consecutive_failures"
  | "scheduled_review"
  | "user_interrupted"
  | "manual"

/** Per-session orchestrator state machine snapshot. */
export interface SessionOrchestratorState {
  readonly sessionID: string
  enabled: boolean
  phase: OrchestratorPhase
  plannerModel?: ModelRef
  executorModel?: ModelRef
  currentPlan?: string
  pendingReviewReason?: ReviewReason
  pendingReviewNote?: string
  consecutiveFailures: number
  executionSteps: number
  switchCount: number
  lastSwitchedModel?: ModelRef
  lastObservedModel?: ModelRef
  observedByPhase: Partial<Record<OrchestratorPhase, ModelRef>>
  modelMismatch: boolean
}

/** In-memory store for session orchestrator state and subagent classification cache. */
export class OrchestratorStore {
  private readonly sessions = new Map<string, SessionOrchestratorState>()
  private readonly subagentCache = new Map<string, boolean>()

  constructor(private readonly config: OrchestratorConfig) {}

  /** Get or initialize state for `sessionID`. */
  getOrCreate(sessionID: string): SessionOrchestratorState {
    const existing = this.sessions.get(sessionID)
    if (existing) return existing
    const created: SessionOrchestratorState = {
      sessionID,
      enabled: this.config.enabledByDefault,
      phase: "plan",
      plannerModel: this.config.planner,
      executorModel: this.config.executor,
      consecutiveFailures: 0,
      executionSteps: 0,
      switchCount: 0,
      observedByPhase: {},
      modelMismatch: false,
    }
    this.sessions.set(sessionID, created)
    return created
  }

  /** Return existing state if present. */
  get(sessionID: string): SessionOrchestratorState | undefined {
    return this.sessions.get(sessionID)
  }

  /** Cache whether `sessionID` is a child/subagent session. */
  setSubagent(sessionID: string, isSubagent: boolean): void {
    this.subagentCache.set(sessionID, isSubagent)
  }

  /** Read cached subagent classification, or `undefined` if unknown. */
  getSubagent(sessionID: string): boolean | undefined {
    return this.subagentCache.get(sessionID)
  }

  /** Record the model observed by the host for the current phase and check for mismatches. */
  recordObservedModel(state: SessionOrchestratorState, model: ModelRef): void {
    state.lastObservedModel = model
    state.observedByPhase[state.phase] = model
    if (state.phase === "plan" && !state.plannerModel) {
      state.plannerModel = model
    }
    const expected = state.phase === "plan" ? state.plannerModel : state.executorModel
    state.modelMismatch = Boolean(expected && !sameModelRef(expected, model))
  }
}
