import { Rpc } from "@opencode/plugin/rpc"

/**
 * RPC contract between the AGY Orchestrator server plugin and its TUI companion.
 * Exported via `./rpc` so the TUI stays decoupled from server state.
 */
export const OrchestratorRpc = Rpc.define({
  id: "agy-orchestrator",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          phase: { type: "string" },
          planner: { type: "string" },
          executor: { type: "string" },
          lastObserved: { type: "string" },
          switchCount: { type: "number" },
          modelMismatch: { type: "boolean" },
          report: { type: "string" },
        },
        required: [
          "enabled",
          "phase",
          "planner",
          "executor",
          "lastObserved",
          "switchCount",
          "modelMismatch",
          "report",
        ],
        additionalProperties: false,
      },
    },
    listModels: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          models: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string" },
                providerID: { type: "string" },
                id: { type: "string" },
                name: { type: "string" },
                variants: { type: "array", items: { type: "string" } },
              },
              required: ["ref", "providerID", "id", "name", "variants"],
              additionalProperties: false,
            },
          },
        },
        required: ["models"],
        additionalProperties: false,
      },
    },
    setModels: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          planner: { type: "string" },
          executor: { type: "string" },
          enable: { type: "boolean" },
          phase: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          phase: { type: "string" },
          planner: { type: "string" },
          executor: { type: "string" },
        },
        required: ["enabled", "phase", "planner", "executor"],
        additionalProperties: false,
      },
    },
  },
  events: {
    state: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          enabled: { type: "boolean" },
          phase: { type: "string" },
          planner: { type: "string" },
          executor: { type: "string" },
          model: { type: "string" },
        },
        required: ["sessionID", "enabled", "phase", "planner", "executor", "model"],
        additionalProperties: false,
      },
    },
    pick: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          target: { type: "string" },
        },
        required: ["sessionID", "target"],
        additionalProperties: false,
      },
    },
    notice: {
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
          variant: { type: "string" },
        },
        required: ["title", "message", "variant"],
        additionalProperties: false,
      },
    },
  },
})
