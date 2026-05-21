export * as Hooks from "."

import { Context, Effect, Layer } from "effect"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { ConfigHooks } from "@/config/hooks"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { serviceUse } from "@/effect/service-use"
import { Session } from "@/session/session"
import { execute as executeCommand } from "./executors/command"
import { execute as executeHttp } from "./executors/http"
import { execute as executePrompt } from "./executors/prompt"
import { execute as executeAgent } from "./executors/agent"
import { defaultResult, mergeResult, rewriteIfPattern, type DispatchResult } from "./shared"

export type { DispatchResult } from "./shared"
export { defaultResult, mergeResult, TIMEOUT_DEFAULT } from "./shared"

const log = Log.create({ service: "hooks" })

// Input passed to dispatch. The synthetic plugin and bus subscription compute
// these targets at the call site since they have the most context about the
// underlying event.
export type DispatchInput = {
  // Used to pick matching `Matcher` entries: tool name for tool events, or
  // '*' for non-tool events so unset matchers always match.
  matcherTarget: string
  // Used to evaluate the per-hook `if` filter via Wildcard.match. For Bash
  // tool calls this is `Bash(${command})`; for non-Bash tools `${tool}`; for
  // non-tool events `*` so any filter pattern containing only wildcards
  // matches.
  ifTarget: string
  // The JSON payload sent to the executor's stdin / request body.
  payload: unknown
}

export interface Interface {
  readonly dispatch: (event: ConfigHooks.EventName, input: DispatchInput) => Effect.Effect<DispatchResult>
  // Cheap predicate used by the synthetic plugin to short-circuit when no
  // hooks are configured. Avoids the overhead of running through the full
  // dispatcher (Effect bridge → config read → matcher walk) on every tool
  // execution and chat message when the feature is unused.
  readonly hasHooks: (event: ConfigHooks.EventName) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Hooks") {}

export const use = serviceUse(Service)

type State = {
  // Per-instance set of `once` hooks that have already executed; subsequent
  // dispatches for these objects are skipped.
  fired: Set<ConfigHooks.Hook>
}

// Build the matcher-evaluation list: filter the event's matcher list down to
// entries whose `matcher` field globs against the matcherTarget. Unset
// `matcher` matches every target.
function selectMatchers(matchers: readonly ConfigHooks.Matcher[], target: string): ConfigHooks.Matcher[] {
  return matchers.filter((m) => {
    if (!m.matcher || m.matcher === "*") return true
    return Wildcard.match(target, m.matcher)
  })
}

// Evaluate the per-hook `if` filter. Empty / undefined filters always pass.
function evaluateIf(hook: ConfigHooks.Hook, ifTarget: string): boolean {
  if (hook.type !== "command" && hook.type !== "prompt" && hook.type !== "http" && hook.type !== "agent") return true
  if (!hook.if) return true
  const pattern = rewriteIfPattern(hook.if)
  return Wildcard.match(ifTarget, pattern)
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const bus = yield* Bus.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Hooks.state")(function* () {
        return { fired: new Set<ConfigHooks.Hook>() }
      }),
    )

    const dispatch = Effect.fn("Hooks.dispatch")(function* (event: ConfigHooks.EventName, input: DispatchInput) {
      const cfg = yield* config.get()
      const eventConfig = cfg.hooks?.[event]
      if (!eventConfig || eventConfig.length === 0) return defaultResult()

      const matched = selectMatchers(eventConfig, input.matcherTarget)
      if (matched.length === 0) return defaultResult()

      const s = yield* InstanceState.get(state)
      const bridge = yield* EffectBridge.make()

      let merged = defaultResult()

      for (const matcher of matched) {
        for (const hook of matcher.hooks) {
          if (hook.once && s.fired.has(hook)) continue

          if (!evaluateIf(hook, input.ifTarget)) continue

          if ((hook.type === "prompt" || hook.type === "agent") && !ConfigHooks.isPromptOrAgentEventAllowed(event)) {
            log.warn("hook type not allowed for event", { event, type: hook.type })
            continue
          }

          const result = yield* runHook(event, hook, input, bridge, bus)

          if (hook.once) s.fired.add(hook)

          merged = mergeResult(merged, result)

          if (merged.blocked || merged.permissionDecision === "deny") {
            return merged
          }
        }
      }

      return merged
    })

    const hasHooks = Effect.fn("Hooks.hasHooks")(function* (event: ConfigHooks.EventName) {
      const cfg = yield* config.get()
      const list = cfg.hooks?.[event]
      return !!list && list.length > 0
    })

    return Service.of({ dispatch, hasHooks })
  }),
)

function runHook(
  event: ConfigHooks.EventName,
  hook: ConfigHooks.Hook,
  input: DispatchInput,
  bridge: EffectBridge.Shape,
  bus: Bus.Interface,
): Effect.Effect<DispatchResult> {
  return Effect.promise(async () => {
    if (hook.type === "command") {
      return executeCommand({
        hook,
        payload: input.payload,
        onAsyncRewakeError: (stderr) => {
          // Surface command failures from asyncRewake hooks back through the
          // session bus so the UI / logs can react. The model rewake itself
          // is deferred for v1; this matches design_decisions.deferred_v1.
          bridge.fork(
            bus.publish(Session.Event.Error, {
              error: new NamedError.Unknown({ message: `hooks.${event}: ${stderr}` }).toObject(),
            }),
          )
        },
      })
    }
    if (hook.type === "http") {
      return executeHttp({ hook, payload: input.payload })
    }
    if (hook.type === "prompt") {
      return executePrompt({ hook, payload: input.payload, event })
    }
    return executeAgent({ hook, payload: input.payload, event })
  })
}

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer), Layer.provide(Config.defaultLayer))
