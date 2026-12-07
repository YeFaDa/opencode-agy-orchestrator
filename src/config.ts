import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/** Reference to an OpenCode V2 model (`providerID/id[:variant]`). */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** Persisted interactive model selection and toggle state stored on disk. */
export interface SavedModels {
  readonly planner?: string
  readonly executor?: string
  readonly enabled?: boolean
}

/** Resolved runtime configuration for the vertical orchestrator plugin. */
export interface OrchestratorConfig {
  readonly planner?: ModelRef
  readonly executor?: ModelRef
  readonly enabledByDefault: boolean
  readonly maxConsecutiveFailures: number
  readonly reviewEverySteps: number
  readonly rootSessionsOnly: boolean
  readonly writeTools: ReadonlySet<string>
}

const DEFAULT_WRITE_TOOLS = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "notebook_edit",
  "delete",
  "delete_file",
  "create_file",
  "replace_file",
  "edit_file",
  "write_file",
]

/** Default path for persisting interactive planner/executor model selections. */
export function getDefaultStatePath(): string {
  return join(homedir(), ".config", "opencode", "agy-orchestrator.json")
}

/** Read saved planner/executor model selections and toggle state from disk. Returns `{}` if missing or invalid. */
export function readSavedModels(filePath?: string | null): SavedModels {
  if (!filePath || !existsSync(filePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>
    return {
      ...(typeof raw.planner === "string" && raw.planner.trim().length > 0
        ? { planner: raw.planner.trim() }
        : {}),
      ...(typeof raw.executor === "string" && raw.executor.trim().length > 0
        ? { executor: raw.executor.trim() }
        : {}),
      ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
    }
  } catch {
    return {}
  }
}

/** Persist interactive planner/executor model selections and toggle state to disk. */
export function writeSavedModels(
  filePath: string | null | undefined,
  models: { planner?: ModelRef; executor?: ModelRef; enabled?: boolean },
): void {
  if (!filePath) return
  mkdirSync(dirname(filePath), { recursive: true })
  const existing = readSavedModels(filePath)
  const planner = models.planner ? formatModelRef(models.planner) : existing.planner
  const executor = models.executor ? formatModelRef(models.executor) : existing.executor
  const enabled = typeof models.enabled === "boolean" ? models.enabled : existing.enabled
  const payload: SavedModels = {
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
    ...(typeof enabled === "boolean" ? { enabled } : {}),
  }
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
}

/**
 * Parse a `"provider/model"` or `"provider/model:variant"` string into a {@link ModelRef}.
 * Throws if the provider or model ID is missing.
 */
export function parseModelRef(raw: string): ModelRef {
  const trimmed = raw.trim()
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid model reference "${raw}". Expected "provider/model" or "provider/model:variant".`,
    )
  }
  const providerID = trimmed.slice(0, slashIdx).trim()
  const rest = trimmed.slice(slashIdx + 1).trim()
  const colonIdx = rest.indexOf(":")
  if (colonIdx === -1) {
    if (!providerID || !rest) {
      throw new Error(
        `Invalid model reference "${raw}". Expected "provider/model" or "provider/model:variant".`,
      )
    }
    return { providerID, id: rest }
  }
  const id = rest.slice(0, colonIdx).trim()
  const variant = rest.slice(colonIdx + 1).trim()
  if (!providerID || !id || !variant) {
    throw new Error(
      `Invalid model reference "${raw}". Expected "provider/model" or "provider/model:variant".`,
    )
  }
  return { providerID, id, variant }
}

/** Format a {@link ModelRef} for display, or `"unset"` when undefined. */
export function formatModelRef(ref: ModelRef | undefined): string {
  if (!ref) return "unset"
  return ref.variant ? `${ref.providerID}/${ref.id}:${ref.variant}` : `${ref.providerID}/${ref.id}`
}

/** Return true if two model references point to the same provider, model ID, and variant. */
export function sameModelRef(a?: ModelRef, b?: ModelRef): boolean {
  if (!a || !b) return false
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "") === (b.variant ?? "")
}

/** Parse a model value from either `"provider/id"` string or `{ providerID, id, variant? }` object. */
function coerceModelRef(value: unknown): ModelRef | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return parseModelRef(value)
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>
    if (typeof rec.providerID === "string" && typeof rec.id === "string") {
      return {
        providerID: rec.providerID,
        id: rec.id,
        ...(typeof rec.variant === "string" && rec.variant.length > 0
          ? { variant: rec.variant }
          : {}),
      }
    }
  }
  return undefined
}

/** Parse a boolean from unknown option or env string. */
function coerceBool(option: unknown, envVal: string | undefined, fallback: boolean): boolean {
  if (typeof option === "boolean") return option
  if (typeof envVal === "string") {
    const normalized = envVal.trim().toLowerCase()
    if (normalized === "1" || normalized === "true" || normalized === "yes") return true
    if (normalized === "0" || normalized === "false" || normalized === "no") return false
  }
  return fallback
}

/** Parse a non-negative integer from unknown option or env string. */
function coerceNonNegInt(
  option: unknown,
  envVal: string | undefined,
  fallback: number,
  min = 0,
): number {
  if (typeof option === "number" && Number.isFinite(option) && option >= min) {
    return Math.floor(option)
  }
  if (typeof envVal === "string" && envVal.trim().length > 0) {
    const parsed = Number.parseInt(envVal.trim(), 10)
    if (Number.isFinite(parsed) && parsed >= min) return parsed
  }
  return fallback
}

/**
 * Load orchestrator configuration by merging `saved` > `options` > `env` > defaults.
 */
export function loadConfig(
  options: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
  saved: SavedModels = {},
): OrchestratorConfig {
  const planner =
    coerceModelRef(saved.planner) ??
    coerceModelRef(options.planner) ??
    coerceModelRef(env.OPENCODE_ORCH_PLANNER)
  const executor =
    coerceModelRef(saved.executor) ??
    coerceModelRef(options.executor) ??
    coerceModelRef(env.OPENCODE_ORCH_EXECUTOR)
  const enabledByDefault =
    typeof saved.enabled === "boolean"
      ? saved.enabled
      : coerceBool(options.enabledByDefault, env.OPENCODE_ORCH_DEFAULT, false)
  const maxConsecutiveFailures = coerceNonNegInt(
    options.maxConsecutiveFailures,
    env.OPENCODE_ORCH_MAX_FAILURES,
    2,
    1,
  )
  const reviewEverySteps = coerceNonNegInt(
    options.reviewEverySteps,
    env.OPENCODE_ORCH_REVIEW_STEPS,
    12,
    0,
  )
  const rootSessionsOnly = coerceBool(options.rootSessionsOnly, env.OPENCODE_ORCH_ROOT_ONLY, true)

  const extraWriteTools = Array.isArray(options.writeTools)
    ? options.writeTools.filter((item): item is string => typeof item === "string")
    : []
  const writeTools = new Set<string>(
    [...DEFAULT_WRITE_TOOLS, ...extraWriteTools].map((name) => name.toLowerCase()),
  )

  return {
    planner,
    executor,
    enabledByDefault,
    maxConsecutiveFailures,
    reviewEverySteps,
    rootSessionsOnly,
    writeTools,
  }
}
