import { describe, expect, test } from "bun:test"
import path from "path"
import os from "os"
import fs from "fs/promises"
import { execute } from "../../src/hooks/executors/command"
import type { ConfigHooks } from "../../src/config/hooks"

async function withTmpdir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hook-cmd-"))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function writeScript(dir: string, name: string, body: string): Promise<string> {
  const file = path.join(dir, name)
  await Bun.write(file, `#!/bin/sh\n${body}\n`)
  await fs.chmod(file, 0o755)
  return file
}

describe("hooks.executors.command", () => {
  test("exit 0 with non-JSON stdout returns the default result", async () => {
    await withTmpdir(async (dir) => {
      const script = await writeScript(dir, "ok.sh", `cat > ${path.join(dir, "stdin.txt")}\necho hello`)
      const hook: ConfigHooks.Command = { type: "command", command: script }
      const result = await execute({ hook, payload: { foo: "bar" } })
      expect(result.blocked).toBe(false)
      expect(result.continue).toBe(true)
      const stdin = await Bun.file(path.join(dir, "stdin.txt")).text()
      expect(JSON.parse(stdin)).toEqual({ foo: "bar" })
    })
  })

  test("exit 0 with JSON stdout maps decision/reason to DispatchResult", async () => {
    await withTmpdir(async (dir) => {
      const script = await writeScript(
        dir,
        "json.sh",
        `cat > /dev/null\necho '{"decision":"block","reason":"nope","systemMessage":"hi"}'`,
      )
      const result = await execute({ hook: { type: "command", command: script }, payload: {} })
      expect(result.blocked).toBe(true)
      expect(result.reason).toBe("nope")
      expect(result.systemMessage).toBe("hi")
    })
  })

  test("exit 2 returns blocked=true with stderr as the reason", async () => {
    await withTmpdir(async (dir) => {
      const script = await writeScript(dir, "err.sh", `cat > /dev/null\necho 'permission denied' >&2\nexit 2`)
      const result = await execute({ hook: { type: "command", command: script }, payload: {} })
      expect(result.blocked).toBe(true)
      expect(result.reason).toBe("permission denied")
    })
  })

  test("non-zero, non-2 exit logs warn and returns the default result", async () => {
    await withTmpdir(async (dir) => {
      const script = await writeScript(dir, "warn.sh", `cat > /dev/null\nexit 3`)
      const result = await execute({ hook: { type: "command", command: script }, payload: {} })
      expect(result.blocked).toBe(false)
      expect(result.continue).toBe(true)
    })
  })

  test("async hooks return immediately without awaiting the process", async () => {
    await withTmpdir(async (dir) => {
      const marker = path.join(dir, "async.marker")
      const script = await writeScript(dir, "async.sh", `cat > /dev/null\nsleep 0.2\ntouch ${marker}`)
      const before = Date.now()
      const result = await execute({ hook: { type: "command", command: script, async: true }, payload: {} })
      const elapsed = Date.now() - before
      expect(result.blocked).toBe(false)
      // 200ms script must not block the dispatch path; allow generous slack
      // for slow CI but still well under the script's sleep time.
      expect(elapsed).toBeLessThan(150)
    })
  })

  test("hook outputs response field beyond the basics", async () => {
    await withTmpdir(async (dir) => {
      const script = await writeScript(
        dir,
        "rich.sh",
        `cat > /dev/null\necho '{"hookSpecificOutput":{"additionalContext":"extra","permissionDecision":"deny","permissionDecisionReason":"why","updatedInput":{"foo":"baz"}}}'`,
      )
      const result = await execute({ hook: { type: "command", command: script }, payload: {} })
      expect(result.additionalContext).toBe("extra")
      expect(result.permissionDecision).toBe("deny")
      expect(result.permissionDecisionReason).toBe("why")
      expect(result.updatedInput).toEqual({ foo: "baz" })
    })
  })
})
