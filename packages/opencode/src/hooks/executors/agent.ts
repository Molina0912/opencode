import * as Log from "@opencode-ai/core/util/log"
import type { ConfigHooks } from "@/config/hooks"
import { defaultResult, type DispatchResult } from "../shared"

const log = Log.create({ service: "hooks.agent" })

export type AgentExecuteInput = {
  hook: ConfigHooks.Agent
  payload: unknown
  event: string
}

// Agent hooks invoke a sub-agent through the TaskTool path which requires a
// session/messageID. Like prompt hooks, v1 logs a warning and passes through.
// TODO: integrate with packages/opencode/src/tool/task.ts to wire this up.
export async function execute(input: AgentExecuteInput): Promise<DispatchResult> {
  log.warn("hooks.agent.unimplemented", {
    event: input.event,
    model: input.hook.model,
    note: "agent hook is a v1 stub; integrate with TaskTool to enable",
  })
  return defaultResult()
}
