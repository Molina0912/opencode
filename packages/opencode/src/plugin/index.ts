import type {
  Hooks,
  PluginInput,
  Plugin as PluginInstance,
  PluginModule,
  WorkspaceAdapter as PluginWorkspaceAdapter,
} from "@opencode-ai/plugin"
import { Config } from "@/config/config"
import { Bus } from "../bus"
import * as Log from "@opencode-ai/core/util/log"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { ServerAuth } from "@/server/auth"
import { CodexAuthPlugin } from "./codex"
import { Session } from "@/session/session"
import { NamedError } from "@opencode-ai/core/util/error"
import { CopilotAuthPlugin } from "./github-copilot/copilot"
import { gitlabAuthPlugin as GitlabAuthPlugin } from "opencode-gitlab-auth"
import { PoeAuthPlugin } from "opencode-poe-auth"
import { CloudflareAIGatewayAuthPlugin, CloudflareWorkersAuthPlugin } from "./cloudflare"
import { AzureAuthPlugin } from "./azure"
import { DigitalOceanAuthPlugin } from "./digitalocean"
import { XaiAuthPlugin } from "./xai"
import { Effect, Layer, Context, Stream } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { errorMessage } from "@/util/error"
import { PluginLoader } from "./loader"
import { parsePluginSpecifier, readPluginId, readV1Plugin, resolvePluginId } from "./shared"
import { registerAdapter } from "@/control-plane/adapters"
import type { WorkspaceAdapter } from "@/control-plane/types"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Hooks as HooksService } from "@/hooks"
import { ConfigHooks } from "@/config/hooks"
import { make as makeHooksDispatchPlugin } from "./hooks"

const log = Log.create({ service: "plugin" })

type State = {
  hooks: Hooks[]
}

// Hook names that follow the (input, output) => Promise<void> trigger pattern
type TriggerName = {
  [K in keyof Hooks]-?: NonNullable<Hooks[K]> extends (input: any, output: any) => Promise<void> ? K : never
}[keyof Hooks]

export interface Interface {
  readonly trigger: <
    Name extends TriggerName,
    Input = Parameters<Required<Hooks>[Name]>[0],
    Output = Parameters<Required<Hooks>[Name]>[1],
  >(
    name: Name,
    input: Input,
    output: Output,
  ) => Effect.Effect<Output>
  readonly list: () => Effect.Effect<Hooks[]>
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

// Built-in plugins that are directly imported (not installed from npm)
const INTERNAL_PLUGINS: PluginInstance[] = [
  CodexAuthPlugin,
  CopilotAuthPlugin,
  GitlabAuthPlugin,
  PoeAuthPlugin,
  CloudflareWorkersAuthPlugin,
  CloudflareAIGatewayAuthPlugin,
  AzureAuthPlugin,
  DigitalOceanAuthPlugin,
  XaiAuthPlugin,
]

function isServerPlugin(value: unknown): value is PluginInstance {
  return typeof value === "function"
}

function getServerPlugin(value: unknown) {
  if (isServerPlugin(value)) return value
  if (!value || typeof value !== "object" || !("server" in value)) return
  if (!isServerPlugin(value.server)) return
  return value.server
}

function getLegacyPlugins(mod: Record<string, unknown>) {
  const seen = new Set<unknown>()
  const result: PluginInstance[] = []

  for (const entry of Object.values(mod)) {
    if (seen.has(entry)) continue
    seen.add(entry)
    const plugin = getServerPlugin(entry)
    if (!plugin) throw new TypeError("Plugin export is not a function")
    result.push(plugin)
  }

  return result
}

async function applyPlugin(load: PluginLoader.Loaded, input: PluginInput, hooks: Hooks[]) {
  const plugin = readV1Plugin(load.mod, load.spec, "server", "detect")
  if (plugin) {
    await resolvePluginId(load.source, load.spec, load.target, readPluginId(plugin.id, load.spec), load.pkg)
    hooks.push(await (plugin as PluginModule).server(input, load.options))
    return
  }

  for (const server of getLegacyPlugins(load.mod)) {
    hooks.push(await server(input, load.options))
  }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const flags = yield* RuntimeFlags.Service
    const hooksSvc = yield* HooksService.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("Plugin.state")(function* (ctx) {
        const hooks: Hooks[] = []
        const bridge = yield* EffectBridge.make()

        function publishPluginError(message: string) {
          bridge.fork(bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() }))
        }

        const { Server } = yield* Effect.promise(() => import("../server/server"))

        const client = createOpencodeClient({
          baseUrl: "http://localhost:4096",
          directory: ctx.directory,
          headers: ServerAuth.headers(),
          fetch: async (...args) => Server.Default().app.fetch(...args),
        })
        const cfg = yield* config.get()
        const input: PluginInput = {
          client,
          project: ctx.project,
          worktree: ctx.worktree,
          directory: ctx.directory,
          experimental_workspace: {
            register(type: string, adapter: PluginWorkspaceAdapter) {
              registerAdapter(ctx.project.id, type, adapter as WorkspaceAdapter)
            },
          },
          get serverUrl(): URL {
            return Server.url ?? new URL("http://localhost:4096")
          },
          // @ts-expect-error
          $: typeof Bun === "undefined" ? undefined : Bun.$,
        }

        for (const plugin of flags.disableDefaultPlugins ? [] : INTERNAL_PLUGINS) {
          log.info("loading internal plugin", { name: plugin.name })
          const init = yield* Effect.tryPromise({
            try: () => plugin(input),
            catch: (err) => {
              log.error("failed to load internal plugin", { name: plugin.name, error: err })
            },
          }).pipe(Effect.option)
          if (init._tag === "Some") hooks.push(init.value)
        }

        const plugins = flags.pure ? [] : (cfg.plugin_origins ?? [])
        if (flags.pure && cfg.plugin_origins?.length) {
          log.info("skipping external plugins in pure mode", { count: cfg.plugin_origins.length })
        }
        if (plugins.length) yield* config.waitForDependencies()

        const loaded = yield* Effect.promise(() =>
          PluginLoader.loadExternal({
            items: plugins,
            kind: "server",
            report: {
              start(candidate) {
                log.info("loading plugin", { path: candidate.plan.spec })
              },
              missing(candidate, _retry, message) {
                log.warn("plugin has no server entrypoint", { path: candidate.plan.spec, message })
              },
              error(candidate, _retry, stage, error, resolved) {
                const spec = candidate.plan.spec
                const cause = error instanceof Error ? (error.cause ?? error) : error
                const message = stage === "load" ? errorMessage(error) : errorMessage(cause)

                if (stage === "install") {
                  const parsed = parsePluginSpecifier(spec)
                  log.error("failed to install plugin", { pkg: parsed.pkg, version: parsed.version, error: message })
                  publishPluginError(`Failed to install plugin ${parsed.pkg}@${parsed.version}: ${message}`)
                  return
                }

                if (stage === "compatibility") {
                  log.warn("plugin incompatible", { path: spec, error: message })
                  publishPluginError(`Plugin ${spec} skipped: ${message}`)
                  return
                }

                if (stage === "entry") {
                  log.error("failed to resolve plugin server entry", { path: spec, error: message })
                  publishPluginError(`Failed to load plugin ${spec}: ${message}`)
                  return
                }

                log.error("failed to load plugin", { path: spec, target: resolved?.entry, error: message })
                publishPluginError(`Failed to load plugin ${spec}: ${message}`)
              },
            },
          }),
        )
        for (const load of loaded) {
          if (!load) continue

          // Keep plugin execution sequential so hook registration and execution
          // order remains deterministic across plugin runs.
          yield* Effect.tryPromise({
            try: () => applyPlugin(load, input, hooks),
            catch: (err) => {
              const message = errorMessage(err)
              log.error("failed to load plugin", { path: load.spec, error: message })
              return message
            },
          }).pipe(
            Effect.catch(() => {
              // TODO: make proper events for this
              // bus.publish(Session.Event.Error, {
              //   error: new NamedError.Unknown({
              //     message: `Failed to load plugin ${load.spec}: ${message}`,
              //   }).toObject(),
              // })
              return Effect.void
            }),
          )
        }

        // Notify plugins of current config
        for (const hook of hooks) {
          yield* Effect.tryPromise({
            try: () => Promise.resolve((hook as any).config?.(cfg)),
            catch: (err) => {
              log.error("plugin config hook failed", { error: err })
            },
          }).pipe(Effect.ignore)
        }

        // Append the synthetic declarative-hooks plugin AFTER user plugins
        // so user plugins still run first when order matters (e.g. they get
        // to mutate tool args before the matcher's `if` filter is evaluated).
        // Cache `hasHooks` per event at plugin init so the hot paths
        // (chat.message, tool.execute.before) don't pay an Effect-bridge
        // round trip on every call when no declarative hooks are configured.
        //
        // NOTE: This cache is built once from the merged config at init and
        // is intentionally not invalidated. v1 has no config hot-reload; if
        // hot-reload lands the cache must be recomputed (or replaced with a
        // lazy lookup) so newly configured events register their handlers.
        const hookEventCache = new Map<ConfigHooks.EventName, boolean>()
        for (const event of ConfigHooks.HOOK_EVENTS) {
          hookEventCache.set(event, !!cfg.hooks?.[event]?.length)
        }
        const hooksDispatchPlugin = makeHooksDispatchPlugin(
          (event, dispatchInput) => bridge.promise(hooksSvc.dispatch(event, dispatchInput)),
          (event) => hookEventCache.get(event) ?? false,
        )
        const dispatchHooks = yield* Effect.tryPromise({
          try: () => hooksDispatchPlugin(input),
          catch: (err) => {
            log.error("failed to load hooks dispatch plugin", { error: err })
          },
        }).pipe(Effect.option)
        if (dispatchHooks._tag === "Some") hooks.push(dispatchHooks.value)

        // Fire Setup once during plugin init. This mirrors Claude Code's
        // app-start hook and is intentionally fire-and-forget.
        log.info("firing Setup hook")
        bridge.fork(
          hooksSvc
            .dispatch("Setup", {
              matcherTarget: "*",
              ifTarget: "*",
              payload: { time: Date.now() },
            })
            .pipe(Effect.asVoid),
        )

        // Subscribe to bus events, fiber interrupted when scope closes
        yield* (yield* bus.subscribeAll()).pipe(
          Stream.runForEach((input) =>
            Effect.sync(() => {
              for (const hook of hooks) {
                void hook["event"]?.({ event: input as any })
              }
              // Forward hook asyncRewake errors to Session.Event.Error so the
              // UI / logs can react. The publish lives here (not inside the
              // Hooks layer) to keep `@/hooks` free of any session schema
              // dependency, which would create a Permission → Hooks → Session
              // → Permission import cycle.
              if (input.type === "hook.asyncRewakeError") {
                const props = input.properties as { event?: string; stderr?: string }
                bridge.fork(
                  bus.publish(Session.Event.Error, {
                    error: new NamedError.Unknown({
                      message: `hooks.${props.event ?? "unknown"}: ${props.stderr ?? ""}`,
                    }).toObject(),
                  }),
                )
              }
              // Hook dispatch runs in a detached fiber so the event delivery
              // loop stays as fast as the original `Effect.sync` version. Tests
              // that rely on event ordering (e.g. session.promptAsync timing in
              // httpapi-sdk) shouldn't see additional latency from declarative
              // hooks even when no hooks are configured.
              const eventNames = busEventToHookName(input.type, input.properties)
              if (!eventNames) return
              const anyConfigured = eventNames.some((name) => hookEventCache.get(name))
              if (!anyConfigured) return
              bridge.fork(dispatchBusEvent(hooksSvc, input))
            }),
          ),
          Effect.forkScoped,
        )

        return { hooks }
      }),
    )

    const trigger = Effect.fn("Plugin.trigger")(function* <
      Name extends TriggerName,
      Input = Parameters<Required<Hooks>[Name]>[0],
      Output = Parameters<Required<Hooks>[Name]>[1],
    >(name: Name, input: Input, output: Output) {
      if (!name) return output
      const s = yield* InstanceState.get(state)
      for (const hook of s.hooks) {
        const fn = hook[name] as any
        if (!fn) continue
        yield* Effect.promise(async () => fn(input, output))
      }
      return output
    })

    const list = Effect.fn("Plugin.list")(function* () {
      const s = yield* InstanceState.get(state)
      return s.hooks
    })

    const init = Effect.fn("Plugin.init")(function* () {
      yield* InstanceState.get(state)
    })

    return Service.of({ trigger, list, init })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(HooksService.layer),
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

// Translate bus events into hook dispatches. Mapping mirrors
// context.json `design_decisions.event_mapping`. Permission and InstanceDisposed
// events have type-narrowed payloads accessed through the bus payload union.
function dispatchBusEvent(hooksSvc: HooksService.Interface, payload: { type: string; properties: any }) {
  return Effect.suspend(() => {
    const props = payload.properties
    const eventName = busEventToHookName(payload.type, props)
    if (!eventName) return Effect.void
    return Effect.gen(function* () {
      // Read the cheap predicate first; if no hooks are configured we skip
      // the full dispatch (which would otherwise allocate matcher walks for
      // every bus event).
      for (const name of eventName) {
        const has = yield* hooksSvc.hasHooks(name)
        if (!has) continue
        yield* hooksSvc.dispatch(name, hookInputForBusEvent(name, props)).pipe(Effect.asVoid)
      }
    })
  }).pipe(Effect.catchCause(() => Effect.void))
}

// Returns the list of HOOK_EVENTS to fire for a given bus event type, or
// undefined if the bus event isn't mapped.
function busEventToHookName(type: string, props: any): readonly ConfigHooks.EventName[] | undefined {
  switch (type) {
    case "session.created":
      return ["SessionStart"]
    case "session.error":
      return ["StopFailure", "Notification"]
    case "session.idle":
      // `Session.Event.Idle` (status.ts) is the actual signal for assistant
      // turn completion. The original `session.updated` gate read a non-existent
      // `info.time.completed` field and so never fired.
      return ["Stop"]
    case "session.compacted":
      return ["PostCompact"]
    case "permission.replied":
      // PermissionRequest is dispatched inline from `permission.ask` so a
      // hook block can actually deny the request. Only the rejection event
      // remains on the bus subscription path.
      return props?.reply === "reject" ? ["PermissionDenied"] : undefined
    case "server.instance.disposed":
      return ["SessionEnd"]
    default:
      return undefined
  }
}

function hookInputForBusEvent(event: ConfigHooks.EventName, props: any): HooksService.DispatchInput {
  switch (event) {
    case "SessionStart":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { session_id: props.sessionID },
      }
    case "StopFailure":
    case "Notification":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { session_id: props.sessionID, error: props.error },
      }
    case "Stop":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { session_id: props.sessionID },
      }
    case "PostCompact":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { session_id: props.sessionID, summary: props.summary },
      }
    case "PermissionDenied":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { session_id: props.sessionID, request_id: props.requestID },
      }
    case "SessionEnd":
      return {
        matcherTarget: "*",
        ifTarget: "*",
        payload: { directory: props.directory },
      }
    default:
      return { matcherTarget: "*", ifTarget: "*", payload: {} }
  }
}

// `Permission.RejectedError` is referenced from the synthetic plugin
// (packages/opencode/src/plugin/hooks.ts) via the `@/permission` import. It
// is constructed when a hook returns `decision: "block"` from the
// `tool.execute.before` handler.

export * as Plugin from "."
