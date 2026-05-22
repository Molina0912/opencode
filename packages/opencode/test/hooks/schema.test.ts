import { describe, expect, test } from "bun:test"
import { ConfigHooks } from "../../src/config/hooks"
import { ConfigParse } from "../../src/config/parse"

describe("ConfigHooks.schema", () => {
  test("decodes a command hook", () => {
    const decoded = ConfigParse.schema(
      ConfigHooks.Hook,
      { type: "command", command: "echo hi", timeout: 1000 },
      "inline",
    )
    expect(decoded.type).toBe("command")
    if (decoded.type === "command") {
      expect(decoded.command).toBe("echo hi")
      expect(decoded.timeout).toBe(1000)
    }
  })

  test("decodes an http hook with headers and allowedEnvVars", () => {
    const decoded = ConfigParse.schema(
      ConfigHooks.Hook,
      {
        type: "http",
        url: "https://example.com/hook",
        headers: { "X-Token": "$MY_TOKEN" },
        allowedEnvVars: ["MY_TOKEN"],
      },
      "inline",
    )
    expect(decoded.type).toBe("http")
    if (decoded.type === "http") {
      expect(decoded.url).toBe("https://example.com/hook")
      expect(decoded.headers?.["X-Token"]).toBe("$MY_TOKEN")
      expect(decoded.allowedEnvVars).toEqual(["MY_TOKEN"])
    }
  })

  test("decodes prompt and agent hooks", () => {
    const prompt = ConfigParse.schema(
      ConfigHooks.Hook,
      { type: "prompt", prompt: "Review $ARGUMENTS", model: "anthropic/claude-3-5-sonnet" },
      "inline",
    )
    expect(prompt.type).toBe("prompt")

    const agent = ConfigParse.schema(
      ConfigHooks.Hook,
      { type: "agent", prompt: "Run integration tests", model: "anthropic/claude-3-5-sonnet" },
      "inline",
    )
    expect(agent.type).toBe("agent")
  })

  test("rejects unknown hook type", () => {
    expect(() => ConfigParse.schema(ConfigHooks.Hook, { type: "webhook", url: "https://x" }, "inline")).toThrow()
  })

  test("rejects command hook missing command field", () => {
    expect(() => ConfigParse.schema(ConfigHooks.Hook, { type: "command" }, "inline")).toThrow()
  })

  test("rejects command hook with non-positive timeout", () => {
    expect(() =>
      ConfigParse.schema(ConfigHooks.Hook, { type: "command", command: "echo", timeout: 0 }, "inline"),
    ).toThrow()
  })

  test("decodes a full hooks Info record", () => {
    const decoded = ConfigParse.schema(
      ConfigHooks.Info,
      {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "./hooks/pre-bash.sh", if: "Bash(git:*)" },
              { type: "http", url: "https://example.com" },
            ],
          },
        ],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "./hooks/user-prompt.sh" }] }],
      },
      "inline",
    )
    expect(decoded.PreToolUse?.[0]?.matcher).toBe("Bash")
    expect(decoded.PreToolUse?.[0]?.hooks).toHaveLength(2)
    expect(decoded.UserPromptSubmit?.[0]?.hooks?.[0]?.type).toBe("command")
  })

  test("rejects unknown event names in Info", () => {
    expect(() =>
      ConfigParse.schema(
        ConfigHooks.Info,
        { NotARealEvent: [{ hooks: [{ type: "command", command: "echo" }] }] },
        "inline",
      ),
    ).toThrow()
  })

  test("isPromptOrAgentEventAllowed enforces the v1 allowlist", () => {
    expect(ConfigHooks.isPromptOrAgentEventAllowed("PreToolUse")).toBe(true)
    expect(ConfigHooks.isPromptOrAgentEventAllowed("PostToolUse")).toBe(true)
    expect(ConfigHooks.isPromptOrAgentEventAllowed("PermissionRequest")).toBe(true)
    expect(ConfigHooks.isPromptOrAgentEventAllowed("UserPromptSubmit")).toBe(false)
    expect(ConfigHooks.isPromptOrAgentEventAllowed("SessionStart")).toBe(false)
  })

  test("HOOK_EVENTS contains exactly 27 names", () => {
    // Spec lists 26; ours has 27 because PostToolUseFailure is split out of
    // PostToolUse. Keep the count stable so unintended additions/removals are
    // visible in the diff.
    expect(ConfigHooks.HOOK_EVENTS.length).toBe(27)
  })
})
