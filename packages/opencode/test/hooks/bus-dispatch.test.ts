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
import { Env } from "../../src/env"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Plugin } from "../../src/plugin"
import { Hooks } from "../../src/hooks"
import { Session } from "../../src/session/session"
import { SessionStatus } from "../../src/session/status"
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
      Layer.provideMerge(Hooks.layer),
      Layer.provideMerge(SessionStatus.defaultLayer),
      Layer.provideMerge(Bus.layer),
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

async function readSentinel(dir: string, file = "fired.txt"): Promise<string> {
  const text = await Bun.file(path.join(dir, file))
    .text()
    .catch(() => "")
  return text
}

async function waitForFile(filePath: string, timeoutMs = 2000): Promise<string> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const exists = await Bun.file(filePath)
      .exists()
      .catch(() => false)
    if (exists) {
      const text = await Bun.file(filePath)
        .text()
        .catch(() => "")
      if (text.length > 0) return text
    }
    await Bun.sleep(20)
  }
  return ""
}

describe("hooks.dispatch via bus events", () => {
  it.live("PostCompact fires when Session.Event.Compacted is published", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "fired.txt")
        const script = await writeScript(dir, "post.sh", `cat > ${path.join(dir, "stdin.txt")}\necho ok > ${sentinel}`)
        return {
          hooksConfig: {
            PostCompact: [
              {
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          // Force the Plugin.layer to initialize so the bus subscription is
          // running before we publish.
          const plugin = yield* Plugin.Service
          yield* plugin.init()
          const bus = yield* Bus.Service
          yield* bus.publish(Session.Event.Compacted, {
            sessionID: "ses-test" as never,
            summary: "summary text from compaction",
          })

          const fired = yield* Effect.promise(() => waitForFile(path.join(dir, "fired.txt")))
          expect(fired.trim()).toBe("ok")

          const stdin = yield* Effect.promise(() => readSentinel(dir, "stdin.txt"))
          const parsed = JSON.parse(stdin)
          expect(parsed.session_id).toBe("ses-test")
          expect(parsed.summary).toBe("summary text from compaction")
        }),
    ),
  )

  it.live("Stop fires on Session.Event.Idle", () =>
    withProject(
      async (dir) => {
        const sentinel = path.join(dir, "stop.txt")
        const script = await writeScript(dir, "stop.sh", `cat > /dev/null\necho ok > ${sentinel}`)
        return {
          hooksConfig: {
            Stop: [
              {
                hooks: [{ type: "command", command: script }],
              },
            ],
          },
        }
      },
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.init()
          const bus = yield* Bus.Service
          yield* bus.publish(SessionStatus.Event.Idle, { sessionID: "ses-test" as never })

          const fired = yield* Effect.promise(() => waitForFile(path.join(dir, "stop.txt")))
          expect(fired.trim()).toBe("ok")
        }),
    ),
  )

  it.live("PostCompact does NOT fire when not configured", () =>
    withProject(
      async () => ({
        hooksConfig: {
          // Configure an unrelated event; PostCompact has no hooks.
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "true" }],
            },
          ],
        },
      }),
      (dir) =>
        Effect.gen(function* () {
          const plugin = yield* Plugin.Service
          yield* plugin.init()
          const bus = yield* Bus.Service
          yield* bus.publish(Session.Event.Compacted, {
            sessionID: "ses-test" as never,
            summary: "ignored",
          })
          // sleep briefly so any (incorrectly) configured handler would run
          yield* Effect.sleep("100 millis")
          const exists = yield* Effect.promise(() =>
            Bun.file(path.join(dir, "fired.txt"))
              .exists()
              .catch(() => false),
          )
          expect(exists).toBe(false)
        }),
    ),
  )
})
