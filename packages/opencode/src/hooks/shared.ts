import { Exit, Schema } from "effect"

// Default per-hook timeout when the user does not configure one.
export const TIMEOUT_DEFAULT = 60_000

// Result returned from each hook executor and merged by the dispatcher.
// Defaults are filled in by `defaultResult()` so callers can spread partials.
export type DispatchResult = {
  blocked: boolean
  reason?: string
  systemMessage?: string
  additionalContext?: string
  permissionDecision?: "allow" | "deny" | "ask"
  permissionDecisionReason?: string
  updatedInput?: unknown
  suppressOutput: boolean
  continue: boolean
  stopReason?: string
}

export function defaultResult(): DispatchResult {
  return { blocked: false, suppressOutput: false, continue: true }
}

// Map from raw hook output JSON (Claude Code contract) to DispatchResult.
// Inputs that are not parseable JSON or do not start with "{" return
// `defaultResult()`. The non-blocking path may include stderr text as a
// non-fatal `reason` for diagnostics.
export function parseHookOutput(stdout: string, stderr: string): DispatchResult {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith("{")) {
    const result = defaultResult()
    if (stderr.trim()) result.reason = stderr.trim()
    return result
  }

  // The Claude Code contract uses JSON; anything that is not JSON falls back
  // to a non-blocking pass-through.
  const parsed = parseJsonSafe(trimmed)
  if (!parsed || typeof parsed !== "object") return defaultResult()

  return mapJsonToResult(parsed as Record<string, unknown>)
}

// Map a parsed JSON object (from command stdout or HTTP body) to DispatchResult.
export function mapJsonToResult(parsed: Record<string, unknown>): DispatchResult {
  const result = defaultResult()

  if (parsed["decision"] === "block") result.blocked = true
  if (typeof parsed["continue"] === "boolean") result.continue = parsed["continue"] as boolean
  if (typeof parsed["suppressOutput"] === "boolean") result.suppressOutput = parsed["suppressOutput"] as boolean
  if (typeof parsed["reason"] === "string") result.reason = parsed["reason"] as string
  if (typeof parsed["systemMessage"] === "string") result.systemMessage = parsed["systemMessage"] as string
  if (typeof parsed["stopReason"] === "string") result.stopReason = parsed["stopReason"] as string

  const specific = parsed["hookSpecificOutput"]
  if (specific && typeof specific === "object") {
    const so = specific as Record<string, unknown>
    if (typeof so["additionalContext"] === "string") result.additionalContext = so["additionalContext"] as string
    if (
      so["permissionDecision"] === "allow" ||
      so["permissionDecision"] === "deny" ||
      so["permissionDecision"] === "ask"
    ) {
      result.permissionDecision = so["permissionDecision"]
    }
    if (typeof so["permissionDecisionReason"] === "string") {
      result.permissionDecisionReason = so["permissionDecisionReason"] as string
    }
    if ("updatedInput" in so) result.updatedInput = so["updatedInput"]
  }

  return result
}

function parseJsonSafe(text: string): unknown {
  // Effect Schema's UnknownFromJsonString decodes JSON strings into unknown
  // values without a user-visible try/catch. Decode failures fall back to
  // `undefined`, matching the prior behavior.
  const exit = Schema.decodeUnknownExit(Schema.UnknownFromJsonString)(text)
  return Exit.isSuccess(exit) ? exit.value : undefined
}

// Merge per-hook results in declaration order. Once any hook returns
// `blocked: true` (or `permissionDecision: 'deny'` for permission events),
// the dispatcher stops invoking further hooks; the merge always favors the
// most explicit value.
export function mergeResult(base: DispatchResult, next: DispatchResult): DispatchResult {
  return {
    blocked: base.blocked || next.blocked,
    reason: next.reason ?? base.reason,
    systemMessage: next.systemMessage ?? base.systemMessage,
    additionalContext: joinContext(base.additionalContext, next.additionalContext),
    permissionDecision: next.permissionDecision ?? base.permissionDecision,
    permissionDecisionReason: next.permissionDecisionReason ?? base.permissionDecisionReason,
    updatedInput: next.updatedInput ?? base.updatedInput,
    suppressOutput: base.suppressOutput || next.suppressOutput,
    continue: base.continue && next.continue,
    stopReason: next.stopReason ?? base.stopReason,
  }
}

function joinContext(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return `${a}\n${b}`
}

// Translate the user's `if` pattern (permission-rule syntax) to the
// Wildcard.match dialect: `Bash(git:*)` → `Bash(git*)`. Other forms pass
// through untouched.
export function rewriteIfPattern(pattern: string): string {
  return pattern.replace(/:\*\)/g, "*)")
}
