import { describe, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { type JSX, testRender } from "@opentui/solid"
import tui, { compactModelLabel, extractVariant, stripVariant } from "../src/tui"

describe("agy-orchestrator TUI companion", () => {
  test("compactModelLabel, stripVariant, and extractVariant handle variants", () => {
    expect(compactModelLabel("ly/gpt-6.1-sol:high")).toBe("gpt-6.1-sol:high")
    expect(compactModelLabel("gemini-flash")).toBe("gemini-flash")
    expect(compactModelLabel("unset")).toBe("unset")
    expect(stripVariant("ly/gpt-6.1-sol:high")).toBe("ly/gpt-6.1-sol")
    expect(stripVariant("ly/gpt-6.1-sol")).toBe("ly/gpt-6.1-sol")
    expect(stripVariant("unset")).toBeUndefined()
    expect(extractVariant("ly/gpt-6.1-sol:high")).toBe("high")
    expect(extractVariant("ly/gpt-6.1-sol")).toBeUndefined()
  })

  test("renders dual-model footer, forwards location, registers keymap safely inside mount, and falls back to data.location.model", async () => {
    const slots: Array<{ append: string; render: (p: { sessionID?: string }) => JSX.Element }> = []
    const handlers = new Map<string, Array<(e: { data: unknown }) => void>>()
    const toasts: Array<unknown> = []
    const setModelCalls: Array<{ input: Record<string, unknown>; options?: unknown }> = []
    const statusOptions: Array<unknown> = []
    const dialogPrompts: Array<string> = []
    const alerts: Array<{ title: string; message: string }> = []
    // Click Planner (has variants -> 2 steps); then "both" -> Planner + Executor; then menu -> "toggle"
    const queuedSelections = [
      "anthropic/claude-opus-4",
      "high",
      "ly/gpt-6.1-sol",
      "__default__",
      "google/gemini-flash",
      "toggle",
    ]
    let keymapLayerCalls = 0
    let inComponentMount = false
    let returnEmptyRpcList = false

    const fakeLocation = { directory: "/project" }

    const context = {
      location: fakeLocation,
      data: {
        location: {
          default: () => fakeLocation,
          model: {
            list: () => [
              {
                providerID: "ly",
                id: "gpt-6.1-sol",
                name: "GPT-6.2 Sol",
                enabled: true,
                variants: [{ id: "low" }, { id: "high" }],
              },
              { providerID: "google", id: "gemini-flash", name: "Gemini Flash", enabled: true },
            ],
            sync: async () => undefined,
          },
        },
      },
      client: {
        rpc: () => ({
          status: async (_input: unknown, options?: unknown) => {
            statusOptions.push(options)
            return {
              enabled: true,
              phase: "plan",
              planner: "ly/gpt-6.1-sol",
              executor: "google/gemini-flash",
              lastObserved: "ly/gpt-6.1-sol",
              switchCount: 2,
              report: "AGY Orchestrator (enabled | phase: plan)\n- Planner model: ly/gpt-6.1-sol",
            }
          },
          listModels: async (_input: unknown, options?: unknown) => {
            expect(options).toEqual({ location: fakeLocation })
            if (returnEmptyRpcList) return { models: [] }
            return {
              models: [
                {
                  ref: "ly/gpt-6.1-sol",
                  providerID: "ly",
                  id: "gpt-6.1-sol",
                  name: "GPT-6.2 Sol",
                  variants: ["low", "high"],
                },
                {
                  ref: "google/gemini-flash",
                  providerID: "google",
                  id: "gemini-flash",
                  name: "Gemini Flash",
                  variants: [],
                },
                {
                  ref: "anthropic/claude-opus-4",
                  providerID: "anthropic",
                  id: "claude-opus-4",
                  name: "Claude Opus 4",
                  variants: ["low", "medium", "high"],
                },
              ],
            }
          },
          setModels: async (input: Record<string, unknown>, options?: unknown) => {
            setModelCalls.push({ input, options })
            return {
              enabled: typeof input.enable === "boolean" ? input.enable : true,
              phase: (input.phase as string | undefined) ?? "plan",
              planner: (input.planner as string | undefined) ?? "ly/gpt-6.1-sol",
              executor: (input.executor as string | undefined) ?? "google/gemini-flash",
            }
          },
          events: {
            on: (name: string, fn: (e: { data: unknown }) => void) => {
              const list = handlers.get(name) ?? []
              list.push(fn)
              handlers.set(name, list)
              return () => {}
            },
          },
        }),
      },
      keymap: {
        layer: () => {
          // Simulate OpenCode V2's owner check: throw if called directly in setup()!
          if (!inComponentMount) {
            throw new Error("keymap.layer must be called inside a component owner")
          }
          keymapLayerCalls += 1
        },
      },
      theme: {
        text: {
          muted: RGBA.fromHex("#888888"),
          feedback: {
            info: { base: RGBA.fromHex("#60a5fa") },
            success: { base: RGBA.fromHex("#44bb66") },
          },
        },
      },
      ui: {
        slot: (claim: { append: string; render: (p: { sessionID?: string }) => JSX.Element }) => {
          slots.push(claim)
          return () => {}
        },
        dialog: {
          select: async (opts: { title: string }) => {
            dialogPrompts.push(opts.title)
            return queuedSelections.shift()
          },
          alert: async (opts: { title: string; message: string }) => {
            alerts.push(opts)
          },
        },
        toast: {
          show: (opts: unknown) => {
            toasts.push(opts)
          },
        },
      },
    } as unknown as Parameters<typeof tui.setup>[0]

    // Must NOT throw during setup() even when keymap.layer enforces component owner!
    const dispose = tui.setup(context) as () => void
    expect(keymapLayerCalls).toBe(0)
    const latestSlot = () => slots.at(-1)!
    let root: Awaited<ReturnType<typeof testRender>> | undefined
    try {
      inComponentMount = true
      const first = await testRender(() => latestSlot().render({ sessionID: "ses_1" }), {
        width: 80,
        height: 3,
      })
      await first.flush()
      await new Promise((r) => setTimeout(r, 15))
      first.renderer.destroy()

      if (import.meta.resolve("solid-js").endsWith("/dist/solid.js")) {
        expect(keymapLayerCalls).toBe(1)
      }
      expect(statusOptions[0]).toEqual({ location: fakeLocation })

      root = await testRender(() => latestSlot().render({ sessionID: "ses_1" }), {
        width: 80,
        height: 3,
      })
      await root.flush()
      const planFrame = root.captureCharFrame()
      expect(planFrame).toContain("[ORCH] ▸Plan:gpt-6.1-sol | Exec:gemini-flash")

      // Click `▸Plan:gpt-6.1-sol` -> opens 2-step dialog.select (model -> variant) and calls rpc.setModels
      const planCol = planFrame.indexOf("▸Plan:gpt-6.1-sol")
      await root.mockMouse.click(planCol + 2, 0)
      await new Promise((r) => setTimeout(r, 15))
      expect(dialogPrompts[0]).toContain("Select Planner (strong brain) Model")
      expect(dialogPrompts[1]).toContain("Thinking / Variant")
      expect(setModelCalls[0]).toEqual({
        input: { sessionID: "ses_1", planner: "anthropic/claude-opus-4:high" },
        options: { location: fakeLocation },
      })

      // State event flips active highlight to Exec
      handlers.get("state")?.forEach((fn) =>
        fn({
          data: {
            sessionID: "ses_1",
            enabled: true,
            phase: "execute",
            planner: "anthropic/claude-opus-4:high",
            executor: "google/gemini-flash",
            model: "google/gemini-flash",
          },
        }),
      )
      await root.flush()
      root.renderer.destroy()
      root = await testRender(() => latestSlot().render({ sessionID: "ses_1" }), {
        width: 80,
        height: 3,
      })
      await root.flush()
      expect(root.captureCharFrame()).toContain("[ORCH] Plan:claude-opus-4:high | ▸Exec:gemini-flash")

      // Fallback to data.location.model when rpc.listModels returns empty
      returnEmptyRpcList = true
      handlers.get("pick")?.forEach((fn) =>
        fn({ data: { sessionID: "ses_1", target: "both" } }),
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(setModelCalls.at(-1)).toEqual({
        input: {
          sessionID: "ses_1",
          planner: "ly/gpt-6.1-sol",
          executor: "google/gemini-flash",
        },
        options: { location: fakeLocation },
      })

      // RPC "pick" event with target "menu" opens control menu and executes "toggle"
      handlers.get("pick")?.forEach((fn) =>
        fn({ data: { sessionID: "ses_1", target: "menu" } }),
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(dialogPrompts.at(-1)).toContain("AGY Orchestrator (PLAN ON)")
      expect(setModelCalls.at(-1)).toEqual({
        input: { sessionID: "ses_1", enable: false },
        options: { location: fakeLocation },
      })

      // RPC "pick" event with target "status" opens dialog.alert with formatted report
      handlers.get("pick")?.forEach((fn) =>
        fn({ data: { sessionID: "ses_1", target: "status" } }),
      )
      await new Promise((r) => setTimeout(r, 15))
      expect(alerts).toHaveLength(1)
      expect(alerts[0]?.message).toContain("AGY Orchestrator (enabled | phase: plan)")

      handlers.get("notice")?.forEach((fn) =>
        fn({ data: { title: "AGY Orchestrator", message: "Switched", variant: "success" } }),
      )
      expect(toasts).toHaveLength(1)
    } finally {
      root?.renderer.destroy()
      dispose()
    }
  })
})
