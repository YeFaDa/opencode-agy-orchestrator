import { Plugin } from "@opencode/plugin"
import { getDefaultStatePath } from "./config"
import { setupOrchestrator, type V2OrchestratorContext } from "./orchestrator"

/**
 * OpenCode V2 plugin entrypoint for AGY Orchestrator.
 * Registers dual-model vertical orchestration hooks, handoff tools, and `/orch`.
 */
export default Plugin.define({
  id: "agy-orchestrator",
  async setup(ctx) {
    const handle = await setupOrchestrator(ctx as unknown as V2OrchestratorContext, {
      stateFilePath: getDefaultStatePath(),
    })
    return () => handle.dispose()
  },
})
