export * as Hooks from "."

import { Context, Effect, Layer, Schema } from "effect"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import * as Log from "@opencode-ai/core/util/log"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Config } from "@/config/config"
import { ConfigHooks } from "@/config/hooks"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { serviceUse } from "@/effect/service-use"
import { execute as executeCommand } from "./executors/command"
import { execute as executeHttp } from "./executors/http"
import { execute as executePrompt } from "./executors/prompt"
import { execute as executeAgent } from "./executors/agent"
import { defaultResult, mergeResult, rewriteIfPattern, type DispatchResult } from "./shared"

export type { DispatchResult } from "./shared"
export { defaultResult, mergeResult, TIMEOUT_DEFAULT } from "./shared"

const log = Log.create({ service: "hooks" })

// Bus event published when an asyncRewake command hook exits non-zero. The
// Plugin layer subscribes to this and forwards it as a Session.Event.Error
// for UI consumers; defining the event here keeps the Hooks module free of
// any @/session/session import (which would create a circular import once
// Permission depends on Hooks).
export const Event = {
  AsyncRewakeError: BusEvent.define(
    "hook.asyncRewakeError",
    Schema.Struct({
      event: Schema.String,
      stderr: Schema.String,
    }),
  ),
}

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
  // dispatches for these hooks are skipped. Keyed by a JSON-stable hash so
  // a future config hot-reload that produces a freshly decoded copy of the
  // same logical hook still hits the cache.
  fired: Set<string>
}

function onceKey(event: ConfigHooks.EventName, matcherIndex: number, hookIndex: number, hook: ConfigHooks.Hook): string {
  return `${event}::${matcherIndex}::${hookIndex}::${JSON.stringify(hook)}`
}

// Build the matcher-evaluation list: filter the event's matcher list down to
// entries whose `matcher` field globs against the matcherTarget. Unset
// `matcher` matches every target.
//
// Exported for tests (test/hooks/matcher.test.ts) so the same predicate the
// dispatcher uses is what the test asserts against; reverting this helper
// would fail the test.
export function selectMatchers(matchers: readonly ConfigHooks.Matcher[], target: string): ConfigHooks.Matcher[] {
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
        return { fired: new Set<string>() }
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
        const matcherIndex = eventConfig.indexOf(matcher)
        for (let hookIndex = 0; hookIndex < matcher.hooks.length; hookIndex++) {
          const hook = matcher.hooks[hookIndex]
          const key = hook.once ? onceKey(event, matcherIndex, hookIndex, hook) : ""
          if (hook.once && s.fired.has(key)) continue

          if (!evaluateIf(hook, input.ifTarget)) continue

          if ((hook.type === "prompt" || hook.type === "agent") && !ConfigHooks.isPromptOrAgentEventAllowed(event)) {
            log.warn("hook type not allowed for event", { event, type: hook.type })
            continue
          }

          const result = yield* runHook(event, hook, input, bridge, bus)

          if (hook.once) s.fired.add(key)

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
          // Surface command failures from asyncRewake hooks via the
          // hook-specific bus event. The Plugin layer subscribes and
          // forwards to Session.Event.Error for the UI; doing the publish
          // here keeps Hooks free of any session schema dependency.
          bridge.fork(bus.publish(Event.AsyncRewakeError, { event, stderr }))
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
