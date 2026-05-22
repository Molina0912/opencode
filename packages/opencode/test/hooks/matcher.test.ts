import { describe, expect, test } from "bun:test"
import { Hooks } from "../../src/hooks"
import type { ConfigHooks } from "../../src/config/hooks"

// Drives the production `Hooks.selectMatchers` helper rather than a local
// reimplementation. Reverting the helper would fail this test.
function matchers(...matcherStrings: (string | undefined)[]): ConfigHooks.Matcher[] {
  return matcherStrings.map((m) => ({ matcher: m, hooks: [] }))
}

function names(selected: ConfigHooks.Matcher[]): (string | undefined)[] {
  return selected.map((m) => m.matcher)
}

describe("hook matcher resolution", () => {
  test("undefined matcher matches every tool", () => {
    expect(names(Hooks.selectMatchers(matchers(undefined), "Bash"))).toEqual([undefined])
    expect(names(Hooks.selectMatchers(matchers(undefined), "Read"))).toEqual([undefined])
    expect(names(Hooks.selectMatchers(matchers(undefined), "Anything"))).toEqual([undefined])
  })

  test("explicit '*' matcher matches every tool", () => {
    expect(names(Hooks.selectMatchers(matchers("*"), "Bash"))).toEqual(["*"])
    expect(names(Hooks.selectMatchers(matchers("*"), "Read"))).toEqual(["*"])
  })

  test("exact tool name matches only that tool", () => {
    expect(names(Hooks.selectMatchers(matchers("Bash"), "Bash"))).toEqual(["Bash"])
    expect(names(Hooks.selectMatchers(matchers("Bash"), "Read"))).toEqual([])
  })

  test("wildcard prefix matches tool family", () => {
    expect(names(Hooks.selectMatchers(matchers("Re*"), "Read"))).toEqual(["Re*"])
    expect(names(Hooks.selectMatchers(matchers("Re*"), "Bash"))).toEqual([])
  })

  test("non-tool events fall back to '*' target so unset matcher matches", () => {
    // For non-tool events the dispatcher sets matcherTarget = '*'; any
    // wildcard pattern should still match.
    expect(names(Hooks.selectMatchers(matchers("*"), "*"))).toEqual(["*"])
    expect(names(Hooks.selectMatchers(matchers(undefined), "*"))).toEqual([undefined])
    // A specific matcher on a non-tool event will not match the '*' target.
    expect(names(Hooks.selectMatchers(matchers("Bash"), "*"))).toEqual([])
  })

  test("returns the subset that matches, in declaration order", () => {
    const list = matchers("Bash", "*", "Read", undefined, "Re*")
    expect(names(Hooks.selectMatchers(list, "Read"))).toEqual(["*", "Read", undefined, "Re*"])
  })
})
