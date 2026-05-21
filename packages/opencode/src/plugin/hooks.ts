import type { Hooks as PluginHooks, Plugin as PluginInstance } from "@opencode-ai/plugin"
import * as Log from "@opencode-ai/core/util/log"
import { Permission } from "@/permission"
import type { ConfigHooks } from "@/config/hooks"
import type { DispatchInput, DispatchResult } from "@/hooks"

const log = Log.create({ service: "plugin.hooks" })

export type DispatchFn = (event: ConfigHooks.EventName, input: DispatchInput) => Promise<DispatchResult>
export type HasHooksFn = (event: ConfigHooks.EventName) => boolean

// Build the synthetic "declarative hooks" plugin. The factory captures a
// dispatcher that runs Hooks.dispatch from a non-Effect context (the plugin
// layer wires it through EffectBridge) and a synchronous `hasHooks`
// predicate populated from the merged config at plugin init time.
//
// For each plugin lifecycle handler we only register a function when the
// underlying HOOK_EVENT(s) actually have hooks configured. This keeps
// `Plugin.trigger` from paying any overhead on hot paths (chat.message,
// tool.execute.before, tool.execute.after) when the user has not configured
// declarative hooks.
export function make(dispatch: DispatchFn, hasHooks: HasHooksFn): PluginInstance {
  return async () => {
    const result: PluginHooks = {}

    if (hasHooks("PreToolUse")) {
      result["tool.execute.before"] = async (input, output) => {
        const tool = input.tool
        const args = output.args
        const ifTarget = buildIfTarget(tool, args)
        const dispatched = await dispatch("PreToolUse", {
          matcherTarget: tool,
          ifTarget,
          payload: {
            session_id: input.sessionID,
            tool_name: tool,
            tool_input: args,
          },
        })

        applyToolUpdates(dispatched, output)

        if (dispatched.blocked || dispatched.permissionDecision === "deny") {
          throw new Permission.RejectedError()
        }
      }
    }

    if (hasHooks("PostToolUse") || hasHooks("PostToolUseFailure")) {
      result["tool.execute.after"] = async (input, output) => {
        const tool = input.tool
        const metadata = output?.metadata
        const failed = !!(metadata && (metadata as { error?: unknown }).error)
        const event: ConfigHooks.EventName = failed ? "PostToolUseFailure" : "PostToolUse"
        if (!hasHooks(event)) return
        const ifTarget = buildIfTarget(tool, input.args)
        const dispatched = await dispatch(event, {
          matcherTarget: tool,
          ifTarget,
          payload: {
            session_id: input.sessionID,
            tool_name: tool,
            tool_input: input.args,
            tool_response: output
              ? {
                  title: output.title,
                  output: output.output,
                  metadata: output.metadata,
                }
              : undefined,
          },
        })

        if (dispatched.additionalContext) {
          log.info("hook supplied additionalContext for PostToolUse", {
            tool,
            length: dispatched.additionalContext.length,
          })
        }
      }
    }

    if (hasHooks("UserPromptSubmit")) {
      result["chat.message"] = async (input, output) => {
        const text = output.parts
          .filter((part): part is { type: "text"; text: string } & typeof part => part.type === "text")
          .map((part) => part.text)
          .join("\n")
        await dispatch("UserPromptSubmit", {
          matcherTarget: "*",
          ifTarget: "*",
          payload: {
            session_id: input.sessionID,
            agent: input.agent,
            prompt: text,
          },
        })
      }
    }

    if (hasHooks("PermissionRequest")) {
      result["permission.ask"] = async (input, output) => {
        const dispatched = await dispatch("PermissionRequest", {
          matcherTarget: "*",
          ifTarget: "*",
          payload: {
            session_id: input.sessionID,
            permission: input,
          },
        })
        if (dispatched.permissionDecision === "deny" || dispatched.blocked) {
          output.status = "deny"
          return
        }
        if (dispatched.permissionDecision === "allow") {
          output.status = "allow"
          return
        }
      }
    }

    if (hasHooks("PreCompact")) {
      result["experimental.session.compacting"] = async (input, output) => {
        const dispatched = await dispatch("PreCompact", {
          matcherTarget: "*",
          ifTarget: "*",
          payload: {
            session_id: input.sessionID,
          },
        })
        if (dispatched.additionalContext) output.context.push(dispatched.additionalContext)
      }
    }

    return result
  }
}

// Build the `if` target string for tool events. Bash uses
// `Bash(${command})` so users can write rules like `Bash(git:*)`; other tools
// just use the tool name so `Read`, `Write|Edit`, etc. match directly.
function buildIfTarget(tool: string, args: unknown): string {
  if (tool === "bash" || tool === "Bash") {
    const command = args && typeof args === "object" ? ((args as { command?: unknown }).command ?? "") : ""
    return `Bash(${typeof command === "string" ? command : ""})`
  }
  return tool
}

// Apply permission decisions and updatedInput from a PreToolUse result.
// Mutates `output.args` in place when updatedInput is supplied so the tool
// runs with the rewritten arguments.
function applyToolUpdates(result: DispatchResult, output: { args: unknown }) {
  if (result.updatedInput && typeof result.updatedInput === "object") {
    Object.assign(output.args as Record<string, unknown>, result.updatedInput as Record<string, unknown>)
  }
}
