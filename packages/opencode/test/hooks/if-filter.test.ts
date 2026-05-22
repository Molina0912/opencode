import { describe, expect, test } from "bun:test"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { rewriteIfPattern } from "../../src/hooks/shared"

function matches(target: string, ifPattern: string): boolean {
  return Wildcard.match(target, rewriteIfPattern(ifPattern))
}

describe("`if` filter evaluation", () => {
  test("rewrites :*) suffix to *)", () => {
    expect(rewriteIfPattern("Bash(git:*)")).toBe("Bash(git*)")
    expect(rewriteIfPattern("Read")).toBe("Read")
    expect(rewriteIfPattern("Bash(git:*) something")).toBe("Bash(git*) something")
  })

  test("Bash(git:*) matches a Bash call with a git command", () => {
    expect(matches("Bash(git status)", "Bash(git:*)")).toBe(true)
    expect(matches("Bash(git push origin main)", "Bash(git:*)")).toBe(true)
  })

  test("Bash(git:*) does not match other Bash calls", () => {
    expect(matches("Bash(npm test)", "Bash(git:*)")).toBe(false)
    expect(matches("Bash(rm -rf /)", "Bash(git:*)")).toBe(false)
  })

  test("tool-only patterns match any invocation", () => {
    expect(matches("Read", "Read")).toBe(true)
    expect(matches("Read", "Re*")).toBe(true)
    expect(matches("Read", "Write")).toBe(false)
  })
})
