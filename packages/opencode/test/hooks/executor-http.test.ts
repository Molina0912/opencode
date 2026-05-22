import { describe, expect, test } from "bun:test"
import { execute } from "../../src/hooks/executors/http"

type ServerHandle = {
  url: string
  port: number
  stop: () => Promise<void>
  inbox: Array<{ headers: Record<string, string>; body: unknown }>
  setResponse: (body: unknown, init?: ResponseInit) => void
}

function startServer(): ServerHandle {
  const inbox: ServerHandle["inbox"] = []
  let response: { body: unknown; init?: ResponseInit; raw?: string } = { body: { ok: true } }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const headers: Record<string, string> = {}
      request.headers.forEach((value, key) => {
        headers[key] = value
      })
      const body = await request.json().catch(() => undefined)
      inbox.push({ headers, body })
      const init: ResponseInit = response.init ?? { status: 200, headers: { "content-type": "application/json" } }
      const text = response.raw ?? JSON.stringify(response.body)
      return new Response(text, init)
    },
  })
  return {
    url: `http://${server.hostname}:${server.port}`,
    port: server.port ?? 0,
    inbox,
    stop: async () => {
      await server.stop()
    },
    setResponse: (body, init) => {
      response = { body, init }
    },
  }
}

describe("hooks.executors.http", () => {
  test("posts the JSON payload and parses the JSON response", async () => {
    const server = startServer()
    try {
      server.setResponse({ decision: "block", reason: "denied" })
      const result = await execute({
        hook: { type: "http", url: server.url + "/hook" },
        payload: { foo: "bar" },
      })
      expect(server.inbox).toHaveLength(1)
      expect(server.inbox[0]?.body).toEqual({ foo: "bar" })
      expect(result.blocked).toBe(true)
      expect(result.reason).toBe("denied")
    } finally {
      await server.stop()
    }
  })

  test("substitutes whitelisted env vars in header values", async () => {
    const server = startServer()
    const previous = process.env.HOOK_TEST_TOKEN
    process.env.HOOK_TEST_TOKEN = "abc"
    try {
      const result = await execute({
        hook: {
          type: "http",
          url: server.url + "/hook",
          headers: { "x-token": "$HOOK_TEST_TOKEN", "x-also": "${HOOK_TEST_TOKEN}-suffix" },
          allowedEnvVars: ["HOOK_TEST_TOKEN"],
        },
        payload: {},
      })
      expect(result.blocked).toBe(false)
      expect(server.inbox[0]?.headers["x-token"]).toBe("abc")
      expect(server.inbox[0]?.headers["x-also"]).toBe("abc-suffix")
    } finally {
      if (previous === undefined) delete process.env.HOOK_TEST_TOKEN
      else process.env.HOOK_TEST_TOKEN = previous
      await server.stop()
    }
  })

  test("env vars not on the whitelist resolve to empty string", async () => {
    const server = startServer()
    const previous = process.env.HOOK_TEST_SECRET
    process.env.HOOK_TEST_SECRET = "should-not-leak"
    try {
      await execute({
        hook: {
          type: "http",
          url: server.url + "/hook",
          headers: { "x-secret": "$HOOK_TEST_SECRET" },
          allowedEnvVars: [],
        },
        payload: {},
      })
      expect(server.inbox[0]?.headers["x-secret"]).toBe("")
    } finally {
      if (previous === undefined) delete process.env.HOOK_TEST_SECRET
      else process.env.HOOK_TEST_SECRET = previous
      await server.stop()
    }
  })

  test("non-2xx responses fall back to the default result", async () => {
    const server = startServer()
    try {
      server.setResponse({ decision: "block" }, { status: 500, headers: { "content-type": "application/json" } })
      const result = await execute({
        hook: { type: "http", url: server.url + "/hook" },
        payload: {},
      })
      expect(result.blocked).toBe(false)
      expect(result.continue).toBe(true)
    } finally {
      await server.stop()
    }
  })

  test("non-JSON responses fall back to the default result", async () => {
    const server = startServer()
    try {
      server.setResponse("hello", { status: 200, headers: { "content-type": "text/plain" } })
      const result = await execute({
        hook: { type: "http", url: server.url + "/hook" },
        payload: {},
      })
      expect(result.blocked).toBe(false)
      expect(result.continue).toBe(true)
    } finally {
      await server.stop()
    }
  })
})
