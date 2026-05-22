import * as Log from "@opencode-ai/core/util/log"
import type { ConfigHooks } from "@/config/hooks"
import { defaultResult, parseHookOutput, TIMEOUT_DEFAULT, type DispatchResult } from "../shared"

const log = Log.create({ service: "hooks.command" })

export type CommandExecuteInput = {
  hook: ConfigHooks.Command
  payload: unknown
  cwd?: string
  // Optional callback invoked when an asyncRewake hook exits non-zero.
  // The callback is fire-and-forget; failures are logged but not rethrown.
  onAsyncRewakeError?: (stderr: string) => void
}

const decoder = new TextDecoder()

async function readStream(stream: ReadableStream<Uint8Array> | undefined | null): Promise<string> {
  if (!stream) return ""
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (value) chunks.push(value)
  }
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decoder.decode(merged)
}

function buildArgs(hook: ConfigHooks.Command): string[] {
  // Parse a custom shell string into argv. Match Bun's `Bun.spawn` signature
  // which takes string[] and runs the binary directly.
  if (!hook.shell) return ["sh", "-c", hook.command]
  const trimmed = hook.shell.trim()
  if (!trimmed) return ["sh", "-c", hook.command]
  // The shell field is split on whitespace; sufficient for "bash -c" style
  // overrides. Quoted/escaped tokens are intentionally not supported here.
  const parts = trimmed.split(/\s+/)
  return [...parts, hook.command]
}

export async function execute(input: CommandExecuteInput): Promise<DispatchResult> {
  const { hook, payload } = input
  const args = buildArgs(hook)
  const timeout = hook.timeout ?? TIMEOUT_DEFAULT
  const isAsync = !!hook.async || !!hook.asyncRewake

  const proc = Bun.spawn(args, {
    cwd: input.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  const writeStdin = (async () => {
    const writer = proc.stdin
    if (!writer) return
    writer.write(JSON.stringify(payload) + "\n")
    await writer.end()
  })()

  // Fire and forget for async hooks. asyncRewake additionally subscribes to
  // the exit and surfaces stderr via the supplied callback (typically a
  // Session.Event.Error publish from the Hooks service).
  if (isAsync) {
    void writeStdin.catch((err) => log.warn("stdin write failed", { error: String(err) }))
    if (hook.asyncRewake) {
      void (async () => {
        try {
          const code = await proc.exited
          if (code === 2) {
            const stderr = await readStream(proc.stderr)
            input.onAsyncRewakeError?.(stderr.trim() || `hook exited 2`)
          }
        } catch (err) {
          log.warn("asyncRewake watcher failed", { error: String(err) })
        }
      })()
    }
    return defaultResult()
  }

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
    proc.kill()
  }, timeout)

  try {
    await writeStdin
    const code = await proc.exited
    clearTimeout(timer)

    if (controller.signal.aborted) {
      const stderr = (await readStream(proc.stderr)).trim()
      log.warn("command hook timed out", { command: hook.command, timeout })
      return { ...defaultResult(), reason: stderr || `hook timed out after ${timeout}ms` }
    }

    const [stdout, stderr] = await Promise.all([readStream(proc.stdout), readStream(proc.stderr)])

    if (code === 2) {
      return { ...defaultResult(), blocked: true, reason: stderr.trim() || `hook exited 2` }
    }

    if (code !== 0) {
      log.warn("command hook exited non-zero", { command: hook.command, code, stderr: stderr.trim() })
      return defaultResult()
    }

    return parseHookOutput(stdout, stderr)
  } catch (err) {
    clearTimeout(timer)
    log.error("command hook failed", { command: hook.command, error: String(err) })
    return defaultResult()
  }
}
