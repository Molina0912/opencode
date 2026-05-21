import * as Log from "@opencode-ai/core/util/log"
import type { ConfigHooks } from "@/config/hooks"
import { defaultResult, mapJsonToResult, TIMEOUT_DEFAULT, type DispatchResult } from "../shared"

const log = Log.create({ service: "hooks.http" })

export type HttpExecuteInput = {
  hook: ConfigHooks.Http
  payload: unknown
  // Optional environment override; defaults to `process.env`.
  env?: Record<string, string | undefined>
}

// Substitute `$VAR` and `${VAR}` against the supplied env, restricted to the
// allowedEnvVars whitelist. Variables not in the whitelist resolve to the
// empty string regardless of whether they exist in the environment.
function substituteEnv(value: string, env: Record<string, string | undefined>, allowed: Set<string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => {
    const name = braced ?? bare
    if (!allowed.has(name)) return ""
    return env[name] ?? ""
  })
}

function buildHeaders(hook: ConfigHooks.Http, env: Record<string, string | undefined>): Record<string, string> {
  const allowed = new Set(hook.allowedEnvVars ?? [])
  const headers: Record<string, string> = { "content-type": "application/json" }
  for (const [key, value] of Object.entries(hook.headers ?? {})) {
    // Normalize keys to lowercase so a user-supplied "Content-Type" overrides
    // the default rather than producing two header entries that differ only
    // in case.
    headers[key.toLowerCase()] = substituteEnv(value, env, allowed)
  }
  return headers
}

export async function execute(input: HttpExecuteInput): Promise<DispatchResult> {
  const { hook, payload } = input
  const env = input.env ?? (process.env as Record<string, string | undefined>)
  const timeout = hook.timeout ?? TIMEOUT_DEFAULT
  const headers = buildHeaders(hook, env)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)

  // Single fetch chain: any failure (network error, abort, JSON parse) flows
  // through `.catch()` to a non-blocking pass-through. Avoids a try/catch
  // covering fetch + json + abort all at once.
  const result = await fetch(hook.url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: controller.signal,
  })
    .then(async (response) => {
      if (!response.ok) {
        log.warn("http hook returned non-2xx", { url: hook.url, status: response.status })
        return defaultResult()
      }
      const contentType = response.headers.get("content-type") ?? ""
      if (!contentType.includes("application/json")) {
        // Non-JSON body is treated as pass-through; the dispatcher continues.
        return defaultResult()
      }
      const parsed = (await response.json()) as unknown
      if (!parsed || typeof parsed !== "object") return defaultResult()
      return mapJsonToResult(parsed as Record<string, unknown>)
    })
    .catch((err) => {
      log.warn("http hook failed", { url: hook.url, error: String(err) })
      return defaultResult()
    })

  clearTimeout(timer)
  return result
}
