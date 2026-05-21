export * as ConfigHooks from "./hooks"

import { Schema } from "effect"
import { PositiveInt } from "@opencode-ai/core/schema"
import { ConfigModelID } from "./model-id"

// Claude-Code-style lifecycle event names. Schema accepts every name; the
// dispatcher decides which ones are wired to bus/plugin sources today and
// which ones are deferred (see context.json `design_decisions.deferred_v1`).
export const HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "PermissionDenied",
  "Setup",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "Elicitation",
  "ElicitationResult",
  "ConfigChange",
  "WorktreeCreate",
  "WorktreeRemove",
  "InstructionsLoaded",
  "CwdChanged",
  "FileChanged",
] as const

export const EventName = Schema.Literals(HOOK_EVENTS).annotate({ identifier: "HookEventName" })
export type EventName = Schema.Schema.Type<typeof EventName>

const commonFields = {
  if: Schema.optional(Schema.String).annotate({
    description:
      "Filter expression using Claude-Code-style pattern syntax (e.g. 'Bash(git:*)' for Bash, bare tool name for others). Hook only runs when the event target matches.",
  }),
  timeout: Schema.optional(PositiveInt).annotate({
    description: "Timeout in milliseconds for the hook to complete. Defaults to 60000 when consumed.",
  }),
  statusMessage: Schema.optional(Schema.String).annotate({
    description: "User-facing message shown while the hook is running.",
  }),
  once: Schema.optional(Schema.Boolean).annotate({
    description: "Run this hook at most once per session.",
  }),
}

export const Command = Schema.Struct({
  type: Schema.Literal("command").annotate({
    description: "Run a shell command and parse its stdout for control flow.",
  }),
  command: Schema.String.annotate({ description: "Shell command to execute." }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Shell binary used to run the command. Defaults to 'sh -c'.",
  }),
  async: Schema.optional(Schema.Boolean).annotate({
    description: "Spawn the command in the background; do not await its result.",
  }),
  asyncRewake: Schema.optional(Schema.Boolean).annotate({
    description: "Like async, but on exit code 2 publish a Session.Event.Error with the stderr output.",
  }),
  ...commonFields,
}).annotate({ identifier: "HookCommand" })
export type Command = Schema.Schema.Type<typeof Command>

export const Prompt = Schema.Struct({
  type: Schema.Literal("prompt").annotate({
    description: "Run a one-shot LLM prompt and parse its output for control flow.",
  }),
  prompt: Schema.String.annotate({
    description: "Prompt template; '$ARGUMENTS' is substituted with the JSON payload.",
  }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in 'provider/model' form. Falls back to small_model from config.",
  }),
  ...commonFields,
}).annotate({ identifier: "HookPrompt" })
export type Prompt = Schema.Schema.Type<typeof Prompt>

export const Http = Schema.Struct({
  type: Schema.Literal("http").annotate({ description: "POST the JSON payload to a URL and parse the response body." }),
  url: Schema.String.annotate({ description: "URL to POST to." }),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "Headers sent with the request. Values support $VAR / ${VAR} substitution against allowedEnvVars.",
  }),
  allowedEnvVars: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Whitelist of environment variable names available for header substitution.",
  }),
  ...commonFields,
}).annotate({ identifier: "HookHttp" })
export type Http = Schema.Schema.Type<typeof Http>

export const Agent = Schema.Struct({
  type: Schema.Literal("agent").annotate({ description: "Spawn a sub-agent to handle the event." }),
  prompt: Schema.String.annotate({ description: "Prompt template sent as the user message." }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in 'provider/model' form. Falls back to small_model from config.",
  }),
  ...commonFields,
}).annotate({ identifier: "HookAgent" })
export type Agent = Schema.Schema.Type<typeof Agent>

export const Hook = Schema.Union([Command, Prompt, Http, Agent]).annotate({
  identifier: "Hook",
  discriminator: "type",
})
export type Hook = Schema.Schema.Type<typeof Hook>

export const Matcher = Schema.Struct({
  matcher: Schema.optional(Schema.String).annotate({
    description: "Glob pattern matched against the tool name (or '*' for non-tool events). Omit to match anything.",
  }),
  hooks: Schema.mutable(Schema.Array(Hook)),
}).annotate({ identifier: "HookMatcher" })
export type Matcher = Schema.Schema.Type<typeof Matcher>

export const Info = Schema.Record(EventName, Schema.optional(Schema.mutable(Schema.Array(Matcher)))).annotate({
  identifier: "HooksConfig",
  description: "Lifecycle hooks keyed by event name.",
})
export type Info = Schema.Schema.Type<typeof Info>

// Prompt and agent hooks need session/messageID context that only PreToolUse,
// PostToolUse, PostToolUseFailure, and PermissionRequest provide. The
// dispatcher defers to this allowlist; schema parsing accepts all
// combinations so users see a soft warning instead of a hard error.
const PROMPT_AGENT_ALLOWED: ReadonlySet<EventName> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
])

export function isPromptOrAgentEventAllowed(event: EventName): boolean {
  return PROMPT_AGENT_ALLOWED.has(event)
}
