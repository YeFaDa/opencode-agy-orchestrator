import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  formatModelRef,
  loadConfig,
  parseModelRef,
  readSavedModels,
  sameModelRef,
  writeSavedModels,
} from "../src/config"

describe("config", () => {
  test("parseModelRef parses provider/id and provider/id:variant", () => {
    expect(parseModelRef("ly/gpt-6.1-sol")).toEqual({
      providerID: "ly",
      id: "gpt-6.1-sol",
    })
    expect(parseModelRef("anthropic/claude-sonnet-4:high")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
      variant: "high",
    })
  })

  test("parseModelRef rejects malformed model references", () => {
    expect(() => parseModelRef("gpt-4")).toThrow(/Invalid model reference/)
    expect(() => parseModelRef("provider/")).toThrow(/Invalid model reference/)
    expect(() => parseModelRef("/model")).toThrow(/Invalid model reference/)
    expect(() => parseModelRef("provider/model:")).toThrow(/Invalid model reference/)
  })

  test("formatModelRef and sameModelRef handle variants and undefined", () => {
    const a = parseModelRef("ly/gpt-6.1-sol:fast")
    const b = parseModelRef("ly/gpt-6.1-sol:fast")
    const c = parseModelRef("ly/gpt-6.1-sol")
    expect(formatModelRef(a)).toBe("ly/gpt-6.1-sol:fast")
    expect(formatModelRef(undefined)).toBe("unset")
    expect(sameModelRef(a, b)).toBe(true)
    expect(sameModelRef(a, c)).toBe(false)
    expect(sameModelRef(a, undefined)).toBe(false)
  })

  test("loadConfig merges options over env over defaults", () => {
    const cfg = loadConfig(
      {
        planner: "anthropic/claude-opus-4",
        maxConsecutiveFailures: 3,
      },
      {
        OPENCODE_ORCH_PLANNER: "ly/gpt-6.1-sol",
        OPENCODE_ORCH_EXECUTOR: "google/gemini-flash",
        OPENCODE_ORCH_DEFAULT: "true",
        OPENCODE_ORCH_REVIEW_STEPS: "8",
      },
    )

    expect(cfg.planner).toEqual({ providerID: "anthropic", id: "claude-opus-4" })
    expect(cfg.executor).toEqual({ providerID: "google", id: "gemini-flash" })
    expect(cfg.enabledByDefault).toBe(true)
    expect(cfg.maxConsecutiveFailures).toBe(3)
    expect(cfg.reviewEverySteps).toBe(8)
    expect(cfg.rootSessionsOnly).toBe(true)
    expect(cfg.writeTools.has("edit")).toBe(true)
    expect(cfg.writeTools.has("write")).toBe(true)
  })

  test("readSavedModels/writeSavedModels round-trip, partial merge, and saved overrides options", () => {
    const filePath = join(tmpdir(), `agy-orch-test-${Date.now()}.json`)
    try {
      expect(readSavedModels(filePath)).toEqual({})
      writeSavedModels(filePath, {
        planner: parseModelRef("ly/gpt-6.1-sol"),
        executor: parseModelRef("google/gemini-flash"),
      })
      writeSavedModels(filePath, { enabled: true })
      const saved = readSavedModels(filePath)
      expect(saved).toEqual({
        planner: "ly/gpt-6.1-sol",
        executor: "google/gemini-flash",
        enabled: true,
      })
      writeSavedModels(filePath, { enabled: false })
      expect(readSavedModels(filePath)).toEqual({
        planner: "ly/gpt-6.1-sol",
        executor: "google/gemini-flash",
        enabled: false,
      })
      const cfg = loadConfig(
        {
          planner: "anthropic/claude-opus-4",
          executor: "anthropic/claude-haiku-4",
          enabledByDefault: true,
        },
        {},
        readSavedModels(filePath),
      )
      expect(cfg.planner).toEqual({ providerID: "ly", id: "gpt-6.1-sol" })
      expect(cfg.executor).toEqual({ providerID: "google", id: "gemini-flash" })
      expect(cfg.enabledByDefault).toBe(false)
    } finally {
      rmSync(filePath, { force: true })
    }
  })
})
