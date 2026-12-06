/** @jsxImportSource @opentui/solid */
import "@opentui/solid"
import { type RGBA, TextAttributes, type TextRenderable } from "@opentui/core"
import { createSignal, onMount } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { OrchestratorRpc } from "./rpc"

interface OrchestratorStateEvent {
  sessionID: string
  enabled: boolean
  phase: string
  planner: string
  executor: string
  model: string
}

interface OrchestratorPickEvent {
  sessionID: string
  target: "menu" | "status" | "both" | "planner" | "executor"
}

interface OrchestratorNoticeEvent {
  title?: string
  message: string
  variant?: "info" | "success" | "warning" | "error"
}

interface CatalogModelEntry {
  ref: string
  providerID: string
  id: string
  name: string
  variants: string[]
}

interface FooterTheme {
  text: {
    muted: RGBA
    feedback: {
      info: { base: RGBA }
      success: { base: RGBA }
    }
  }
}

/** Shorten `"provider/model-name"` to `"model-name"` for compact footer badges. */
export function compactModelLabel(model: string): string {
  if (!model || model === "unset") return "unset"
  const slash = model.indexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

/** Return `"provider/id"` without `:variant`, or `undefined` when unset. */
export function stripVariant(ref: string | undefined): string | undefined {
  if (!ref || ref === "unset") return undefined
  const slash = ref.indexOf("/")
  if (slash <= 0) return ref
  const colon = ref.indexOf(":", slash + 1)
  return colon >= 0 ? ref.slice(0, colon) : ref
}

/** Extract the `:variant` suffix after the model ID, or `undefined` if none. */
export function extractVariant(ref: string | undefined): string | undefined {
  if (!ref || ref === "unset") return undefined
  const slash = ref.indexOf("/")
  if (slash <= 0) return undefined
  const colon = ref.indexOf(":", slash + 1)
  return colon >= 0 && colon < ref.length - 1 ? ref.slice(colon + 1) : undefined
}

/** Accept only an un-dragged primary-button release as a click. */
function isPrimaryClick(event: { button: number; isDragging?: boolean }): boolean {
  return event.button === 0 && event.isDragging !== true
}

/**
 * Render the dual-model footer bar and register TUI `/orch-*` keymap commands
 * inside a component owner (required by OpenCode V2's `context.keymap.layer`).
 */
function OrchestratorFooter(props: {
  sessionID: string
  state: OrchestratorStateEvent | undefined
  theme: FooterTheme
  onPick: (sessionID: string, target: "both" | "planner" | "executor") => void
  onMountKeymap: () => void
}) {
  onMount(() => {
    props.onMountKeymap()
  })

  if (!props.state || !props.state.enabled) {
    return <box width={0} height={0} />
  }

  const isPlan = props.state.phase === "plan"
  let plannerText: TextRenderable | undefined
  let executorText: TextRenderable | undefined

  return (
    <box flexDirection="row" alignItems="center">
      <text fg={props.theme.text.muted} selectable={false}>[ORCH] </text>
      <box
        onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
          if (event.button === 0) event.stopPropagation?.()
        }}
        onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
          if (isPrimaryClick(event)) {
            event.stopPropagation?.()
            props.onPick(props.sessionID, "planner")
          }
        }}
        onMouseOver={() => {
          if (plannerText) {
            plannerText.attributes =
              (isPlan ? TextAttributes.BOLD : TextAttributes.NONE) | TextAttributes.UNDERLINE
          }
        }}
        onMouseOut={() => {
          if (plannerText) {
            plannerText.attributes = isPlan ? TextAttributes.BOLD : TextAttributes.NONE
          }
        }}
      >
        <text
          ref={(node) => (plannerText = node as unknown as TextRenderable)}
          fg={isPlan ? props.theme.text.feedback.info.base : props.theme.text.muted}
          attributes={isPlan ? TextAttributes.BOLD : TextAttributes.NONE}
          selectable={false}
        >
          {isPlan ? "▸" : ""}Plan:{compactModelLabel(props.state.planner)}
        </text>
      </box>
      <text fg={props.theme.text.muted} selectable={false}> | </text>
      <box
        onMouseDown={(event: { button: number; stopPropagation?: () => void }) => {
          if (event.button === 0) event.stopPropagation?.()
        }}
        onMouseUp={(event: { button: number; isDragging?: boolean; stopPropagation?: () => void }) => {
          if (isPrimaryClick(event)) {
            event.stopPropagation?.()
            props.onPick(props.sessionID, "executor")
          }
        }}
        onMouseOver={() => {
          if (executorText) {
            executorText.attributes =
              (!isPlan ? TextAttributes.BOLD : TextAttributes.NONE) | TextAttributes.UNDERLINE
          }
        }}
        onMouseOut={() => {
          if (executorText) {
            executorText.attributes = !isPlan ? TextAttributes.BOLD : TextAttributes.NONE
          }
        }}
      >
        <text
          ref={(node) => (executorText = node as unknown as TextRenderable)}
          fg={!isPlan ? props.theme.text.feedback.success.base : props.theme.text.muted}
          attributes={!isPlan ? TextAttributes.BOLD : TextAttributes.NONE}
          selectable={false}
        >
          {!isPlan ? "▸" : ""}Exec:{compactModelLabel(props.state.executor)}
        </text>
      </box>
    </box>
  )
}

/**
 * Terminal companion for AGY Orchestrator.
 *
 * When enabled, `prompt.footer.status` renders both `Plan:<model>` and `Exec:<model>`
 * side-by-side with the active phase highlighted. Clicking either label, running
 * `/orch models|planner|executor`, or using the `/orch-*` palette opens OpenCode's
 * native model picker dialog.
 */
export default Plugin.define({
  id: "agy-orchestrator.tui",
  setup(context) {
    const rpc = context.client.rpc(
      OrchestratorRpc as unknown as Parameters<typeof context.client.rpc>[0],
    ) as unknown as {
      status(
        input: { sessionID: string },
        options?: { location?: unknown },
      ): Promise<{
        enabled: boolean
        phase: string
        planner: string
        executor: string
        lastObserved: string
        switchCount?: number
        modelMismatch?: boolean
        report?: string
      }>
      listModels(
        input: Record<string, never>,
        options?: { location?: unknown },
      ): Promise<{ models: CatalogModelEntry[] }>
      setModels(
        input: {
          sessionID: string
          planner?: string
          executor?: string
          enable?: boolean
          phase?: string
        },
        options?: { location?: unknown },
      ): Promise<{ enabled: boolean; phase: string; planner: string; executor: string }>
      events: {
        on(
          name: "state" | "pick" | "notice",
          handler: (event: { data: unknown }) => void,
        ): () => void
      }
    }

    const getLocation = (): unknown => {
      const ctxAny = context as unknown as {
        location?: unknown
        data?: { location?: { default?: () => unknown } }
      }
      return ctxAny.location ?? ctxAny.data?.location?.default?.()
    }

    const states = new Map<string, OrchestratorStateEvent>()
    const inFlight = new Set<string>()
    const [tick, setTick] = createSignal(0)
    let activeSessionID = ""
    let keymapRegistered = false
    let disposed = false
    let offFooter: (() => void) | undefined

    const showToast = (opts: OrchestratorNoticeEvent) => {
      const toastApi = (context.ui as unknown as {
        toast?: { show?: (o: OrchestratorNoticeEvent) => void }
      }).toast
      toastApi?.show?.({
        title: opts.title ?? "AGY Orchestrator",
        message: opts.message,
        variant: opts.variant ?? "info",
      })
    }

    const resolveSessionID = (panelSessionID?: string): string => {
      if (panelSessionID) return panelSessionID
      const routerApi = (context.ui as unknown as {
        router?: { current?: () => { type?: string; sessionID?: string } }
      }).router
      const route = routerApi?.current?.()
      if (route?.type === "session" && route.sessionID) return route.sessionID
      return activeSessionID
    }

    const listCatalogModels = async (location: unknown): Promise<CatalogModelEntry[]> => {
      const fromRpc = await rpc.listModels({}, { location }).catch(() => ({ models: [] as CatalogModelEntry[] }))
      if (fromRpc.models.length > 0) return fromRpc.models

      // Fallback to TUI's location model cache if server catalog RPC returned empty.
      const dataModel = (context as unknown as {
        data?: {
          location?: {
            model?: {
              list?: (loc?: unknown) => Array<{
                providerID: string
                id: string
                name?: string
                enabled?: boolean
                variants?: Array<string | { id?: string }>
              }> | undefined
              sync?: (loc?: unknown) => Promise<void>
            }
          }
        }
      }).data?.location?.model
      let cached = dataModel?.list?.(location)
      if ((!cached || cached.length === 0) && dataModel?.sync) {
        await dataModel.sync(location).catch(() => undefined)
        cached = dataModel?.list?.(location)
      }
      return (cached ?? [])
        .filter((m) => m.enabled !== false)
        .map((m) => ({
          ref: `${m.providerID}/${m.id}`,
          providerID: m.providerID,
          id: m.id,
          name: m.name ?? m.id,
          variants: (m.variants ?? [])
            .map((v) => (typeof v === "string" ? v.trim() : (v?.id ?? "").trim()))
            .filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx),
        }))
        .sort((a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name))
    }

    const refresh = async (sessionID: string) => {
      if (!sessionID || disposed || inFlight.has(sessionID)) return
      inFlight.add(sessionID)
      try {
        const res = await rpc.status({ sessionID }, { location: getLocation() })
        if (disposed) return
        const activeModel = res.phase === "plan" ? res.planner : res.executor
        states.set(sessionID, {
          sessionID,
          enabled: res.enabled,
          phase: res.phase,
          planner: res.planner,
          executor: res.executor,
          model: activeModel !== "unset" ? activeModel : res.lastObserved,
        })
        setTick((n) => n + 1)
        registerFooter()
      } catch {
        // Companion stays silent if server RPC is unavailable.
      } finally {
        inFlight.delete(sessionID)
      }
    }

    const pickModels = async (
      sessionID: string,
      target: "both" | "planner" | "executor",
    ): Promise<void> => {
      try {
        const dialogApi = (context.ui as unknown as {
          dialog?: {
            select?: <T>(opts: {
              title: string
              placeholder?: string
              current?: T
              options: ReadonlyArray<{
                title: string
                value: T
                description?: string
                footer?: string
                category?: string
              }>
            }) => Promise<T | undefined>
          }
        }).dialog
        if (!dialogApi?.select) {
          showToast({
            message: "Use `/orch models <provider/planner> <provider/executor>` to set models.",
            variant: "info",
          })
          return
        }

        const location = getLocation()
        const models = await listCatalogModels(location)
        if (models.length === 0) {
          showToast({
            message: "No enabled models found. Use `/orch models <provider/planner> <provider/executor>`.",
            variant: "warning",
          })
          return
        }

        const byRef = new Map(models.map((m) => [m.ref, m]))
        const options = models.map((m) => ({
          title: m.name,
          value: m.ref,
          description: m.ref,
          footer: m.variants.length > 0 ? m.variants.join("/") : undefined,
          category: m.providerID,
        }))
        const currentState = states.get(sessionID)

        const pickOne = async (
          roleLabel: string,
          currentRef: string | undefined,
        ): Promise<string | undefined> => {
          const chosenRef = await dialogApi.select!({
            title: `AGY Orchestrator: Select ${roleLabel} Model`,
            placeholder: "Filter models...",
            current: stripVariant(currentRef),
            options,
          })
          if (!chosenRef) return undefined
          const entry = byRef.get(chosenRef)
          if (!entry || entry.variants.length === 0) return chosenRef

          const currentBase = stripVariant(currentRef)
          const currentVariant =
            currentBase === chosenRef ? (extractVariant(currentRef) ?? "__default__") : "__default__"
          const chosenVariant = await dialogApi.select!({
            title: `${roleLabel} — Thinking / Variant (${entry.name})`,
            placeholder: "Select thinking effort...",
            current: currentVariant,
            options: [
              {
                title: "Default",
                value: "__default__",
                description: chosenRef,
              },
              ...entry.variants.map((v) => ({
                title: v,
                value: v,
                description: `${chosenRef}:${v}`,
              })),
            ],
          })
          if (!chosenVariant) return undefined
          return chosenVariant === "__default__" ? chosenRef : `${chosenRef}:${chosenVariant}`
        }

        let chosenPlanner: string | undefined
        let chosenExecutor: string | undefined

        if (target === "both" || target === "planner") {
          chosenPlanner = await pickOne("Planner (strong brain)", currentState?.planner)
          if (!chosenPlanner) return
        }

        if (target === "both" || target === "executor") {
          chosenExecutor = await pickOne("Executor (fast hands)", currentState?.executor)
          if (!chosenExecutor && target === "executor") return
        }

        if (!chosenPlanner && !chosenExecutor) return
        const res = await rpc.setModels(
          {
            sessionID,
            ...(chosenPlanner ? { planner: chosenPlanner } : {}),
            ...(chosenExecutor ? { executor: chosenExecutor } : {}),
          },
          { location },
        )
        states.set(sessionID, {
          sessionID,
          enabled: res.enabled,
          phase: res.phase,
          planner: res.planner,
          executor: res.executor,
          model: res.phase === "plan" ? res.planner : res.executor,
        })
        setTick((n) => n + 1)
        registerFooter()
      } catch (err) {
        showToast({
          message: `Model picker failed: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        })
      }
    }

    const applyModelResponse = (
      sessionID: string,
      res: { enabled: boolean; phase: string; planner: string; executor: string },
    ) => {
      states.set(sessionID, {
        sessionID,
        enabled: res.enabled,
        phase: res.phase,
        planner: res.planner,
        executor: res.executor,
        model: res.phase === "plan" ? res.planner : res.executor,
      })
      setTick((n) => n + 1)
      registerFooter()
    }

    const showStatusModal = async (sessionID: string): Promise<void> => {
      try {
        const location = getLocation()
        const res = await rpc.status({ sessionID }, { location })
        const message =
          res.report ??
          [
            `State: ${res.enabled ? `${res.phase.toUpperCase()} (ON)` : "OFF"}`,
            `Planner: ${res.planner}`,
            `Executor: ${res.executor}`,
            `Last observed: ${res.lastObserved}`,
          ].join("\n")
        const dialogApi = (context.ui as unknown as {
          dialog?: { alert?: (opts: { title: string; message: string }) => Promise<void> }
        }).dialog
        if (dialogApi?.alert) {
          await dialogApi.alert({ title: "AGY Orchestrator Status", message })
          return
        }
        showToast({ message, variant: "info" })
      } catch (err) {
        showToast({
          message: `Status failed: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        })
      }
    }

    const openMenu = async (sessionID: string): Promise<void> => {
      try {
        const dialogApi = (context.ui as unknown as {
          dialog?: {
            select?: <T>(opts: {
              title: string
              placeholder?: string
              options: ReadonlyArray<{ title: string; value: T; description?: string }>
            }) => Promise<T | undefined>
          }
        }).dialog
        if (!dialogApi?.select) {
          await showStatusModal(sessionID)
          return
        }

        const location = getLocation()
        const status = await rpc.status({ sessionID }, { location })
        const modeTag = status.enabled ? `${status.phase.toUpperCase()} ON` : "OFF"
        const options: Array<{ title: string; value: string; description?: string }> = [
          {
            title: status.enabled ? "Disable Orchestrator" : "Enable Orchestrator",
            value: "toggle",
            description: status.enabled
              ? "Return session to standard single-model mode"
              : "Enable Plan (read-only) -> Execute dual-model handoff",
          },
          {
            title: "Select Planner & Executor Models",
            value: "both",
            description: `Plan: ${status.planner} | Exec: ${status.executor}`,
          },
          {
            title: "Select Planner Model (strong brain)",
            value: "planner",
            description: `Current: ${status.planner}`,
          },
          {
            title: "Select Executor Model (fast hands)",
            value: "executor",
            description: `Current: ${status.executor}`,
          },
        ]
        if (status.enabled) {
          options.push({
            title: status.phase === "plan" ? "Switch Phase -> Execute" : "Switch Phase -> Plan",
            value: status.phase === "plan" ? "phase_execute" : "phase_plan",
            description: `Currently in ${status.phase} phase`,
          })
        }
        options.push({
          title: "Show Detailed Status",
          value: "status",
          description: `Observed: ${status.lastObserved} (${status.switchCount ?? 0} switches)`,
        })

        const action = await dialogApi.select({
          title: `AGY Orchestrator (${modeTag})`,
          placeholder: "Choose an action...",
          options,
        })
        if (!action) return

        if (action === "toggle") {
          const res = await rpc.setModels(
            { sessionID, enable: !status.enabled },
            { location },
          )
          applyModelResponse(sessionID, res)
          return
        }
        if (action === "phase_execute" || action === "phase_plan") {
          const res = await rpc.setModels(
            { sessionID, phase: action === "phase_execute" ? "execute" : "plan" },
            { location },
          )
          applyModelResponse(sessionID, res)
          return
        }
        if (action === "status") {
          await showStatusModal(sessionID)
          return
        }
        if (action === "both" || action === "planner" || action === "executor") {
          await pickModels(sessionID, action)
        }
      } catch (err) {
        showToast({
          message: `Menu failed: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
        })
      }
    }

    const mountKeymapLayer = () => {
      if (keymapRegistered) return
      const keymapApi = (context as unknown as {
        keymap?: {
          layer?: (input: () => {
            mode?: string
            commands?: ReadonlyArray<{
              id?: string
              title?: string
              description?: string
              group?: string
              palette?: true
              slash?: { name: string }
              run: () => void
            }>
          }) => void
        }
      }).keymap
      if (typeof keymapApi?.layer !== "function") return
      keymapRegistered = true
      try {
        keymapApi.layer(() => ({
          mode: "base",
          commands: [
            {
              id: "agy-orchestrator.menu",
              title: "AGY Orchestrator: Open Control Menu",
              description: "Toggle orchestration, pick Planner/Executor models, or inspect status",
              group: "AGY Orchestrator",
              palette: true,
              slash: { name: "orch-menu" },
              run: () => {
                const sid = resolveSessionID()
                if (sid) void openMenu(sid)
              },
            },
            {
              id: "agy-orchestrator.pick-models",
              title: "AGY Orchestrator: Pick Planner & Executor Models",
              description: "Interactively choose Planner (brain) and Executor (hands) models",
              group: "AGY Orchestrator",
              palette: true,
              slash: { name: "orch-models" },
              run: () => {
                const sid = resolveSessionID()
                if (sid) void pickModels(sid, "both")
              },
            },
            {
              id: "agy-orchestrator.pick-planner",
              title: "AGY Orchestrator: Pick Planner Model",
              description: "Choose the Planner model for Plan Mode",
              group: "AGY Orchestrator",
              palette: true,
              slash: { name: "orch-planner" },
              run: () => {
                const sid = resolveSessionID()
                if (sid) void pickModels(sid, "planner")
              },
            },
            {
              id: "agy-orchestrator.pick-executor",
              title: "AGY Orchestrator: Pick Executor Model",
              description: "Choose the Executor model for Execute Mode",
              group: "AGY Orchestrator",
              palette: true,
              slash: { name: "orch-executor" },
              run: () => {
                const sid = resolveSessionID()
                if (sid) void pickModels(sid, "executor")
              },
            },
          ],
        }))
      } catch {
        keymapRegistered = false
      }
    }

    const registerFooter = () => {
      offFooter?.()
      offFooter = context.ui.slot({
        append: "prompt.footer.status",
        render: (panel: { sessionID?: string }) => {
          tick()
          const sessionID = resolveSessionID(panel.sessionID)
          if (sessionID) activeSessionID = sessionID
          const state = sessionID ? states.get(sessionID) : undefined
          if (sessionID && !state && !inFlight.has(sessionID)) {
            void refresh(sessionID)
          }
          return (
            <OrchestratorFooter
              sessionID={sessionID}
              state={state}
              theme={context.theme as unknown as FooterTheme}
              onPick={(sid, target) => {
                void pickModels(sid, target)
              }}
              onMountKeymap={mountKeymapLayer}
            />
          )
        },
      })
    }

    const offState = rpc.events.on("state", (event) => {
      const data = event.data as OrchestratorStateEvent
      if (!data?.sessionID) return
      states.set(data.sessionID, data)
      setTick((n) => n + 1)
      registerFooter()
    })

    const offPick = rpc.events.on("pick", (event) => {
      const data = event.data as OrchestratorPickEvent
      if (!data?.sessionID) return
      if (data.target === "menu") {
        void openMenu(data.sessionID)
        return
      }
      if (data.target === "status") {
        void showStatusModal(data.sessionID)
        return
      }
      void pickModels(data.sessionID, data.target ?? "both")
    })

    const offNotice = rpc.events.on("notice", (event) => {
      const data = event.data as OrchestratorNoticeEvent
      if (!data?.message) return
      showToast(data)
    })

    registerFooter()

    return () => {
      disposed = true
      offState()
      offPick()
      offNotice()
      offFooter?.()
    }
  },
})
