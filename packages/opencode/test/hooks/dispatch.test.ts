import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import fs from "fs/promises"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config/config"
import { EffectBridge } from "../../src/effect/bridge"
import { Env } from "../../src/env"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Plugin } from "../../src/plugin"
import { Hooks } from "../../src/hooks"
import { Permission } from "../../src/permission"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { NpmTest } from "../fake/npm"

const configLayer = Config.layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(AuthTest.empty),
  Layer.provide(AccountTest.empty),
  Layer.provide(NpmTest.noop),
  Layer.provide(FetchHttpClient.layer),
)

const it = testEffect(
  Layer.mergeAll(
    Plugin.layer.pipe(
      Layer.provide(Hooks.layer),
      Layer.provide(Bus.layer),
      Layer.provide(configLayer),
      Layer.provide(RuntimeFlags.layer({ disableDefaultPlugins: true })),
    ),
    CrossSpawnSpawner.defaultLayer,
  ),
)

async function writeScript(dir: string, name: string, body: string): Promise<string> {
  const file = path.join(dir, name)
  await Bun.write(file, `#!/bin/sh\n${body}\n`)
  await fs.chmod(file, 0o755)
  return file
}

function withProject<A, E, R>(
  init: (dir: string) => Promise<{ hooksConfig: Record<string, unknown> }>,
  self: (dir: string) => Effect.Effect<A, E, R>,
) {
  return provideTmpdirInstance((dir) =>
    Effect.gen(function* () {
      const { hooksConfig } = yield* Effect.promise(() => init(dir))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(dir, "opencode.json"),
          JSON.stringify(
            {
              $schema: "https://opencode.ai/config.json",
              hooks: hooksConfig,
            },
            null,
            2,
          ),
        ),
      )
      return yield* self(dir)
    }),
  )
}

describe("hooks.dispatch via Plugin.trigger('tool.execute.before')", () => {
  it.live("runs a configured PreToolUse command hook", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "fired.txt")
        const script = await writeScript(dir, "pre.sh", `cat > ${path.join(dir, "stdin.txt")}\necho ok > ${sentinel}`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-test" },
            { args: { command: "git status" } },
          )

          const fired = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "fired.txt"))
              .text()
              .catch(() => ""),
          )
          expect(fired.trim()).toBe("ok")

          const stdin = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "stdin.txt"))
              .text()
              .catch(() => ""),
          )
          const parsed = JSON.parse(stdin)
          expect(parsed.tool_name).toBe("Bash")
          expect(parsed.tool_input).toEqual({ command: "git status" })
        }),
    ),
  )

  it.live("hook returning exit 2 throws Permission.RejectedError", () =>
    withProject(
      async (dir) => {
        const script = await writeScript(dir, "block.sh", `cat > /dev/null\necho 'no way' >&2\nexit 2`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      () =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          const exit = yield* plugin
            .trigger(
              "tool.execute.before",
              { tool: "Bash", sessionID: "ses-test", callID: "call-test" },
              { args: { command: "git push" } },
            )
            .pipe(Effect.exit)
          // The synthetic plugin throws Permission.RejectedError on block,
          // which Plugin.trigger surfaces as a defect / failure cause.
          expect(exit._tag).toBe("Failure")
          if (exit._tag === "Failure") {
            const text = String(exit.cause)
            expect(text).toContain("PermissionRejectedError")
          }
        }),
    ),
  )

  it.live("non-matching matcher does not invoke the hook", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "fired.txt")
        const script = await writeScript(dir, "pre.sh", `cat > /dev/null\necho ok > ${sentinel}`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Read",
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-test" },
            { args: { command: "git status" } },
          )
          const exists = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "fired.txt"))
              .exists()
              .catch(() => false),
          )
          expect(exists).toBe(false)
        }),
    ),
  )

  it.live("if filter Bash(git:*) only runs for git commands", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "fired.txt")
        const script = await writeScript(dir, "pre.sh", `cat > /dev/null\necho ok >> ${sentinel}`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: script, if: "Bash(git:*)" }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-1" },
            { args: { command: "npm test" } },
          )
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-2" },
            { args: { command: "git status" } },
          )
          const fired = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "fired.txt"))
              .text()
              .catch(() => ""),
          )
          expect(fired.trim().split("\n").filter(Boolean)).toHaveLength(1)
        }),
    ),
  )

  it.live("once: true skips subsequent invocations", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "fired.txt")
        const script = await writeScript(dir, "pre.sh", `cat > /dev/null\necho ok >> ${sentinel}`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: script, once: true }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-1" },
            { args: { command: "git status" } },
          )
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: "Bash", sessionID: "ses-test", callID: "call-2" },
            { args: { command: "git status" } },
          )
          const fired = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "fired.txt"))
              .text()
              .catch(() => ""),
          )
          expect(fired.trim().split("\n").filter(Boolean)).toHaveLength(1)
        }),
    ),
  )

  // Reference Permission.RejectedError so the import is not tree-shaken in
  // tests that only run the suite via `bun test`.
  void Permission.RejectedError

  it.live("hook block surfaces as Permission.RejectedError instance through run.promise", () =>
    withProject(
      async (dir) => {
        const script = await writeScript(dir, "block.sh", `cat > /dev/null\necho 'no way' >&2\nexit 2`)
        return {
          hooksConfig: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      () =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          const bridge = yield* EffectBridge.make()
          // Mirror the wrapping used by session/tools.ts: bridge.promise wraps
          // Effect.gen → plugin.trigger("tool.execute.before"), and the AI SDK
          // sees a Promise rejection. The processor's `failToolCall` does an
          // `error instanceof Permission.RejectedError` check; this asserts
          // the instance survives the bridge round-trip end-to-end.
          const caught = yield* Effect.promise(() =>
            bridge
              .promise(
                Effect.gen(function* () {
                  yield* plugin.trigger(
                    "tool.execute.before",
                    { tool: "Bash", sessionID: "ses-test", callID: "call-test" },
                    { args: { command: "git push --force" } },
                  )
                }),
              )
              .then(
                () => undefined as unknown,
                (err) => err as unknown,
              ),
          )
          expect(caught).toBeInstanceOf(Permission.RejectedError)
        }),
    ),
  )
})
