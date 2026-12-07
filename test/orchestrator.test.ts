import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSavedModels } from "../src/config"
import { setupOrchestrator, type V2OrchestratorContext } from "../src/orchestrator"

type HookHandler = (event: never) => unknown
type ToolDef = {
  name: string
  description: string
  input: Record<string, unknown>
  execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>
}
type CommandDef = {
  name: string
  description: string
  execute(input: {
    sessionID: string
    prompt: { text: string; files?: ReadonlyArray<unknown> }
    delivery: "steer" | "queue"
  }): Promise<void>
}

function createHarness(
  options: Record<string, unknown> = {},
  parentBySession: Record<string, string | null> = {},
  catalogModels: Array<{
    providerID: string
    id: string
    name?: string
    enabled?: boolean
    variants?: Array<string | { id: string }>
  }> = [],
  sessionModels: Record<string, { providerID: string; id: string; variant?: string }> = {},
) {
  const sessionHooks = new Map<string, HookHandler>()
  const toolHooks = new Map<string, HookHandler>()
  const tools = new Map<string, ToolDef>()
  const commands = new Map<string, CommandDef>()
  const switchedModels: Array<{ sessionID: string; model: unknown }> = []
  const synthetics: Array<Record<string, unknown>> = []
  const prompts: Array<Record<string, unknown>> = []
  const rpcEvents: Array<{ name: string; data: unknown }> = []
  let rpcHandlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {}

  const ctx: V2OrchestratorContext = {
    options,
    session: {
      get: async ({ sessionID }) => ({
        id: sessionID,
        parentID: parentBySession[sessionID] ?? null,
        ...(sessionModels[sessionID] ? { model: sessionModels[sessionID] } : {}),
      }),
      prompt: async (input) => {
        prompts.push(input)
        return { id: "msg_1" }
      },
      synthetic: async (input) => {
        synthetics.push(input)
        return { id: "syn_1" }
      },
      switchModel: async (input) => {
        switchedModels.push(input)
        return undefined
      },
      hook: async (name, cb) => {
        sessionHooks.set(name, cb)
        return { dispose: async () => undefined }
      },
    },
    tool: {
      transform: async (cb) => {
        cb({
          add(def) {
            tools.set(def.name, def)
          },
        })
        return { dispose: async () => undefined }
      },
      hook: async (name, cb) => {
        toolHooks.set(name, cb)
        return { dispose: async () => undefined }
      },
    },
    command: {
      transform: async (cb) => {
        cb({
          add(def) {
            commands.set(def.name, def)
          },
        })
        return { dispose: async () => undefined }
      },
    },
    rpc: {
      register: async (_def, handlers) => {
        rpcHandlers = handlers
        return {
          dispose: async () => undefined,
          events: {
            emit: async (name, data) => {
              rpcEvents.push({ name, data })
              return undefined
            },
          },
        }
      },
    },
    catalog: {
      model: {
        list: async () => ({ data: catalogModels }),
        default: async () => {
          const first = catalogModels.find((m) => m.enabled !== false)
          return first ? { data: { providerID: first.providerID, id: first.id } } : {}
        },
      },
    },
  }

  return {
    ctx,
    sessionHooks,
    toolHooks,
    tools,
    commands,
    switchedModels,
    synthetics,
    prompts,
    rpcEvents,
    getRpcHandlers: () => rpcHandlers,
  }
}

describe("setupOrchestrator", () => {
  test("Plan Mode hides/blocks write tools and exit_plan_mode switches to executorModel", async () => {
    const h = createHarness({
      planner: "ly/gpt-6.1-sol",
      executor: "google/gemini-flash",
      enabledByDefault: true,
    })
    const handle = await setupOrchestrator(h.ctx, { stateFilePath: null })

    // 1. User prompt sets planner model
    await h.sessionHooks.get("prompt")!({ sessionID: "ses_1" } as never)
    expect(h.switchedModels.at(-1)).toEqual({
      sessionID: "ses_1",
      model: { providerID: "ly", id: "gpt-6.1-sol" },
    })

    // 2. Context hook in Plan Mode strips write tools & enter_plan_mode, injects plan prompt
    const ctxEvent = {
      sessionID: "ses_1",
      model: { providerID: "ly", id: "gpt-6.1-sol" },
      system: [] as Array<{ type: string; text: string }>,
      tools: {
        read: {},
        grep: {},
        edit: {},
        write: {},
        exit_plan_mode: {},
        enter_plan_mode: {},
      } as Record<string, unknown>,
    }
    await h.sessionHooks.get("context")!(ctxEvent as never)
    expect(Object.keys(ctxEvent.tools)).toEqual(["read", "grep", "exit_plan_mode"])
    expect(ctxEvent.system[0]?.text).toContain("<orchestrator_plan_mode")

    // 3. Hard-blocks write tool in Plan Mode
    await expect(
      h.toolHooks.get("execute.before")!({ sessionID: "ses_1", tool: "edit" } as never),
    ).rejects.toThrow(/disabled in Plan Mode/)

    // 4. exit_plan_mode switches to Execute Mode + executorModel
    const exitResult = await h.tools.get("exit_plan_mode")!.execute(
      { plan: "1. Edit src/app.ts\n2. Run bun test" },
      { sessionID: "ses_1" },
    )
    expect(exitResult.content).toContain("Switched to Execute Mode on google/gemini-flash")
    expect(h.switchedModels.at(-1)).toEqual({
      sessionID: "ses_1",
      model: { providerID: "google", id: "gemini-flash" },
    })

    // 5. Context hook in Execute Mode restores write tools & hides exit_plan_mode
    const execCtxEvent = {
      sessionID: "ses_1",
      model: { providerID: "google", id: "gemini-flash" },
      system: [] as Array<{ type: string; text: string }>,
      tools: {
        read: {},
        edit: {},
        exit_plan_mode: {},
        enter_plan_mode: {},
      } as Record<string, unknown>,
    }
    await h.sessionHooks.get("context")!(execCtxEvent as never)
    expect(Object.keys(execCtxEvent.tools)).toEqual(["read", "edit", "enter_plan_mode"])
    expect(execCtxEvent.system[0]?.text).toContain("<orchestrator_execute_mode")
    expect(execCtxEvent.system[0]?.text).toContain("1. Edit src/app.ts")

    await handle.dispose()
  })

  test("auto-returns to Planner after consecutive tool failures or scheduled review", async () => {
    const h = createHarness({
      planner: "ly/gpt-6.1-sol",
      executor: "google/gemini-flash",
      enabledByDefault: true,
      maxConsecutiveFailures: 2,
      reviewEverySteps: 3,
    })
    const handle = await setupOrchestrator(h.ctx, { stateFilePath: null })

    await h.tools.get("exit_plan_mode")!.execute({ plan: "Run checks" }, { sessionID: "ses_2" })

    // 1st failure stays in execute
    await h.toolHooks.get("execute.after")!({
      sessionID: "ses_2",
      tool: "bash",
      status: "error",
      error: { message: "exit 1" },
    } as never)
    expect(handle.store.get("ses_2")?.phase).toBe("execute")

    // 2nd consecutive failure triggers rollback to Plan Mode + plannerModel
    await h.toolHooks.get("execute.after")!({
      sessionID: "ses_2",
      tool: "bash",
      status: "error",
      error: { message: "exit 2" },
    } as never)
    expect(handle.store.get("ses_2")?.phase).toBe("plan")
    expect(handle.store.get("ses_2")?.pendingReviewReason).toBe("consecutive_failures")
    expect(h.switchedModels.at(-1)?.model).toEqual({ providerID: "ly", id: "gpt-6.1-sol" })

    // Re-enter execute and hit scheduled_review at 3 completed steps
    await h.tools.get("exit_plan_mode")!.execute({ plan: "Continue" }, { sessionID: "ses_2" })
    for (let i = 0; i < 3; i += 1) {
      await h.toolHooks.get("execute.after")!({
        sessionID: "ses_2",
        tool: "read",
        status: "completed",
      } as never)
    }
    expect(handle.store.get("ses_2")?.phase).toBe("plan")
    expect(handle.store.get("ses_2")?.pendingReviewReason).toBe("scheduled_review")

    await handle.dispose()
  })

  test("enter_plan_mode and new user prompt return control to Planner", async () => {
    const h = createHarness({
      planner: "ly/gpt-6.1-sol",
      executor: "google/gemini-flash",
      enabledByDefault: true,
    })
    const handle = await setupOrchestrator(h.ctx, { stateFilePath: null })

    await h.tools.get("exit_plan_mode")!.execute({ plan: "Step 1" }, { sessionID: "ses_3" })
    const back = await h.tools.get("enter_plan_mode")!.execute(
      { report: "Need design decision on schema." },
      { sessionID: "ses_3" },
    )
    expect(back.content).toContain("Returned to Plan Mode")
    expect(handle.store.get("ses_3")?.pendingReviewReason).toBe("executor_requested")

    // Re-enter execute, then simulate user interrupting with a new prompt
    await h.tools.get("exit_plan_mode")!.execute({ plan: "Step 2" }, { sessionID: "ses_3" })
    await h.sessionHooks.get("prompt")!({ sessionID: "ses_3" } as never)
    expect(handle.store.get("ses_3")?.phase).toBe("plan")
    expect(handle.store.get("ses_3")?.pendingReviewReason).toBe("user_interrupted")

    // Next user prompt while already in plan phase clears stale pendingReviewReason
    await h.sessionHooks.get("prompt")!({ sessionID: "ses_3" } as never)
    expect(handle.store.get("ses_3")?.pendingReviewReason).toBeUndefined()

    await handle.dispose()
  })

  test("/orch command configures models, toggles state, reports status, and dispatches goals", async () => {
    const h = createHarness({ enabledByDefault: false })
    const handle = await setupOrchestrator(h.ctx, { stateFilePath: null })
    const orch = h.commands.get("orch")!

    await orch.execute({
      sessionID: "ses_cmd",
      prompt: { text: "models ly/gpt-6.1-sol google/gemini-flash" },
      delivery: "queue",
    })
    await orch.execute({
      sessionID: "ses_cmd",
      prompt: { text: "on" },
      delivery: "queue",
    })
    expect(handle.store.get("ses_cmd")?.enabled).toBe(true)
    expect(h.switchedModels.at(-1)?.model).toEqual({ providerID: "ly", id: "gpt-6.1-sol" })

    const files = [{ uri: "file:///repo/a.ts", mention: { start: 4, end: 9, text: "@a.ts" } }]
    await orch.execute({
      sessionID: "ses_cmd",
      prompt: { text: "Fix @a.ts", files },
      delivery: "steer",
    })
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toEqual({
      sessionID: "ses_cmd",
      text: "Fix @a.ts",
      delivery: "steer",
      files,
    })

    const status = (await h.getRpcHandlers().status!({ sessionID: "ses_cmd" }, {})) as {
      enabled: boolean
      planner: string
      executor: string
    }
    expect(status.enabled).toBe(true)
    expect(status.planner).toBe("ly/gpt-6.1-sol")
    expect(status.executor).toBe("google/gemini-flash")

    await handle.dispose()
  })

  test("skips child/subagent sessions (e.g. opencode-ensemble teammates) when rootSessionsOnly=true", async () => {
    const h = createHarness(
      {
        planner: "ly/gpt-6.1-sol",
        executor: "google/gemini-flash",
        enabledByDefault: true,
        rootSessionsOnly: true,
      },
      { ses_child: "ses_lead" },
    )
    const handle = await setupOrchestrator(h.ctx, { stateFilePath: null })

    const childCtx = {
      sessionID: "ses_child",
      system: [] as Array<{ type: string; text: string }>,
      tools: { edit: {}, exit_plan_mode: {}, enter_plan_mode: {} } as Record<string, unknown>,
    }
    await h.sessionHooks.get("context")!(childCtx as never)
    expect(Object.keys(childCtx.tools)).toEqual(["edit"])
    expect(childCtx.system).toHaveLength(0)

    await expect(
      h.commands.get("orch")!.execute({
        sessionID: "ses_child",
        prompt: { text: "status" },
        delivery: "queue",
      }),
    ).rejects.toThrow(/subagent session/)

    await handle.dispose()
  })

  test("listModels, setModels persistence, and /orch interactive pick events", async () => {
    const stateFilePath = join(tmpdir(), `agy-orch-state-${Date.now()}.json`)
    const h = createHarness(
      { enabledByDefault: true },
      {},
      [
        {
          providerID: "ly",
          id: "gpt-6.1-sol",
          name: "GPT-6.2 Sol",
          enabled: true,
          variants: [{ id: "low" }, { id: "high" }],
        },
        { providerID: "google", id: "gemini-flash", name: "Gemini Flash", enabled: true },
        { providerID: "disabled", id: "old", name: "Disabled Model", enabled: false },
      ],
    )
    const handle = await setupOrchestrator(h.ctx, { stateFilePath })

    try {
      const listed = (await h.getRpcHandlers().listModels!({}, {})) as {
        models: Array<{
          ref: string
          providerID: string
          id: string
          name: string
          variants: string[]
        }>
      }
      expect(listed.models).toEqual([
        {
          ref: "google/gemini-flash",
          providerID: "google",
          id: "gemini-flash",
          name: "Gemini Flash",
          variants: [],
        },
        {
          ref: "ly/gpt-6.1-sol",
          providerID: "ly",
          id: "gpt-6.1-sol",
          name: "GPT-6.2 Sol",
          variants: ["low", "high"],
        },
      ])

      const updated = (await h.getRpcHandlers().setModels!(
        {
          sessionID: "ses_pick",
          planner: "ly/gpt-6.1-sol:high",
          executor: "google/gemini-flash",
          enable: true,
        },
        {},
      )) as { enabled: boolean; phase: string; planner: string; executor: string }
      expect(updated).toEqual({
        enabled: true,
        phase: "plan",
        planner: "ly/gpt-6.1-sol:high",
        executor: "google/gemini-flash",
      })
      expect(readSavedModels(stateFilePath)).toEqual({
        planner: "ly/gpt-6.1-sol:high",
        executor: "google/gemini-flash",
        enabled: true,
      })
      expect(h.switchedModels.at(-1)).toEqual({
        sessionID: "ses_pick",
        model: { providerID: "ly", id: "gpt-6.1-sol", variant: "high" },
      })
      expect(h.rpcEvents.filter((e) => e.name === "state").at(-1)?.data).toEqual({
        sessionID: "ses_pick",
        enabled: true,
        phase: "plan",
        planner: "ly/gpt-6.1-sol:high",
        executor: "google/gemini-flash",
        model: "ly/gpt-6.1-sol:high",
      })

      expect(Array.from(h.commands.keys())).toEqual(["orch", "orch-menu"])

      const orch = h.commands.get("orch")!
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "" }, delivery: "queue" })
      await h.commands.get("orch-menu")!.execute({ sessionID: "ses_pick", prompt: { text: "" }, delivery: "queue" })
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "status" }, delivery: "queue" })
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "models" }, delivery: "queue" })
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "planner" }, delivery: "queue" })
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "executor" }, delivery: "queue" })
      await orch.execute({ sessionID: "ses_pick", prompt: { text: "pick" }, delivery: "queue" })

      const picks = h.rpcEvents.filter((e) => e.name === "pick").map((e) => e.data)
      expect(picks).toEqual([
        { sessionID: "ses_pick", target: "status" },
        { sessionID: "ses_pick", target: "menu" },
        { sessionID: "ses_pick", target: "status" },
        { sessionID: "ses_pick", target: "both" },
        { sessionID: "ses_pick", target: "planner" },
        { sessionID: "ses_pick", target: "executor" },
        { sessionID: "ses_pick", target: "both" },
      ])

      // setModels supports phase switching and disable-with-restore
      const execPhase = (await h.getRpcHandlers().setModels!(
        { sessionID: "ses_pick", phase: "execute" },
        {},
      )) as { enabled: boolean; phase: string }
      expect(execPhase.phase).toBe("execute")
      expect(h.switchedModels.at(-1)?.model).toEqual({ providerID: "google", id: "gemini-flash" })

      const disabled = (await h.getRpcHandlers().setModels!(
        { sessionID: "ses_pick", enable: false },
        {},
      )) as { enabled: boolean; phase: string; planner: string; executor: string }
      expect(disabled).toEqual({
        enabled: false,
        phase: "plan",
        planner: "ly/gpt-6.1-sol:high",
        executor: "google/gemini-flash",
      })
      expect(h.switchedModels.at(-1)?.model).toEqual({
        providerID: "ly",
        id: "gpt-6.1-sol",
        variant: "high",
      })
      expect(readSavedModels(stateFilePath)).toEqual({
        planner: "ly/gpt-6.1-sol:high",
        executor: "google/gemini-flash",
        enabled: false,
      })

      // Also verify `/orch on` with literal `/orch ` prefix and session.model + catalog fallback
      const h2 = createHarness(
        { enabledByDefault: false },
        {},
        [{ providerID: "ly", id: "gpt-6.1-sol", name: "GPT-6.2 Sol", enabled: true }],
        { ses_session_model: { providerID: "opencode-go", id: "subq-savant", variant: "high" } },
      )
      const handle2 = await setupOrchestrator(h2.ctx, { stateFilePath: null })
      await h2.commands.get("orch")!.execute({
        sessionID: "ses_session_model",
        prompt: { text: "/orch on" },
        delivery: "queue",
      })
      expect(handle2.store.get("ses_session_model")?.enabled).toBe(true)
      expect(handle2.store.get("ses_session_model")?.plannerModel).toEqual({
        providerID: "opencode-go",
        id: "subq-savant",
        variant: "high",
      })
      await h2.commands.get("orch")!.execute({
        sessionID: "ses_prefix",
        prompt: { text: "/orch on" },
        delivery: "queue",
      })
      expect(handle2.store.get("ses_prefix")?.plannerModel).toEqual({
        providerID: "ly",
        id: "gpt-6.1-sol",
      })
      await handle2.dispose()
    } finally {
      await handle.dispose()
      rmSync(stateFilePath, { force: true })
    }
  })

  test("/orch on and /orch off persist enabled state across new sessions and restarts", async () => {
    const stateFilePath = join(tmpdir(), `agy-orch-toggle-${Date.now()}.json`)
    try {
      const h1 = createHarness({ enabledByDefault: false })
      const handle1 = await setupOrchestrator(h1.ctx, { stateFilePath })

      await h1.commands.get("orch")!.execute({
        sessionID: "ses_1",
        prompt: { text: "/orch on" },
        delivery: "queue",
      })
      expect(readSavedModels(stateFilePath).enabled).toBe(true)
      expect(handle1.store.getOrCreate("ses_new_same_proc").enabled).toBe(true)
      await handle1.dispose()

      // Simulate restart with enabledByDefault=false: persisted enabled=true wins
      const h2 = createHarness({ enabledByDefault: false })
      const handle2 = await setupOrchestrator(h2.ctx, { stateFilePath })
      expect(handle2.store.getOrCreate("ses_after_restart").enabled).toBe(true)

      await h2.commands.get("orch")!.execute({
        sessionID: "ses_after_restart",
        prompt: { text: "/orch off" },
        delivery: "queue",
      })
      expect(readSavedModels(stateFilePath).enabled).toBe(false)
      expect(handle2.store.getOrCreate("ses_after_off").enabled).toBe(false)
      await handle2.dispose()

      // Simulate second restart: persisted enabled=false wins
      const h3 = createHarness({ enabledByDefault: true })
      const handle3 = await setupOrchestrator(h3.ctx, { stateFilePath })
      expect(handle3.store.getOrCreate("ses_after_off_restart").enabled).toBe(false)
      await handle3.dispose()
    } finally {
      rmSync(stateFilePath, { force: true })
    }
  })
})
