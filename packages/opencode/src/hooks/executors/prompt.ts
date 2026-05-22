import * as Log from "@opencode-ai/core/util/log"
import type { ConfigHooks } from "@/config/hooks"
import { defaultResult, type DispatchResult } from "../shared"

const log = Log.create({ service: "hooks.prompt" })

export type PromptExecuteInput = {
  hook: ConfigHooks.Prompt
  payload: unknown
  event: string
}

// Prompt hooks need a session/messageID to run a one-shot LLM completion.
// That context is not available from the dispatch site today, so v1 logs a
// warning and treats the hook as a pass-through. See the TODO in
// packages/opencode/src/tool/task.ts for the future implementation path.
export async function execute(input: PromptExecuteInput): Promise<DispatchResult> {
  log.warn("hooks.prompt.unimplemented", {
    event: input.event,
    model: input.hook.model,
    note: "prompt hook is a v1 stub; integrate with TaskTool to enable",
  })
  return defaultResult()
}
