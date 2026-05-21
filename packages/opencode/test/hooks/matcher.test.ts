import { describe, expect, test } from "bun:test"
import { Wildcard } from "@opencode-ai/core/util/wildcard"

// The dispatcher's `selectMatchers` helper is a private function, but its
// behavior is just `Wildcard.match(target, matcher)` with the special-case
// that empty/'*' matches anything. The same predicate is reused here so the
// test stays representative without exporting internals.
function matches(target: string, matcher: string | undefined): boolean {
  if (!matcher || matcher === "*") return true
  return Wildcard.match(target, matcher)
}

describe("hook matcher resolution", () => {
  test("undefined matcher matches every tool", () => {
    expect(matches("Bash", undefined)).toBe(true)
    expect(matches("Read", undefined)).toBe(true)
    expect(matches("Anything", undefined)).toBe(true)
  })

  test("explicit '*' matcher matches every tool", () => {
    expect(matches("Bash", "*")).toBe(true)
    expect(matches("Read", "*")).toBe(true)
  })

  test("exact tool name matches only that tool", () => {
    expect(matches("Bash", "Bash")).toBe(true)
    expect(matches("Read", "Bash")).toBe(false)
  })

  test("wildcard prefix matches tool family", () => {
    expect(matches("Read", "Re*")).toBe(true)
    expect(matches("Bash", "Re*")).toBe(false)
  })

  test("non-tool events fall back to '*' target so unset matcher matches", () => {
    // For non-tool events the dispatcher sets matcherTarget = '*'; any
    // wildcard pattern should still match.
    expect(matches("*", "*")).toBe(true)
    expect(matches("*", undefined)).toBe(true)
    // A specific matcher on a non-tool event will not match the '*' target.
    expect(matches("*", "Bash")).toBe(false)
  })
})
