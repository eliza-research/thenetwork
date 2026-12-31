import { describe, expect, test } from "vitest"
import { parseOklch } from "../src/oklch.ts"

describe("design-system parseOklch", () => {
  test("reads the canonical token spellings", () => {
    expect(parseOklch("oklch(0.985 0 0)")).toEqual([0.985, 0, 0])
    expect(parseOklch("oklch(1 0 0)")).toEqual([1, 0, 0])
    expect(parseOklch("oklch(0.5 0.18 27)")).toEqual([0.5, 0.18, 27])
    expect(parseOklch("oklch(.5 .13 150)")).toEqual([0.5, 0.13, 150])
  })

  test("a component with two decimal points is malformed, not NaN", () => {
    expect(() => parseOklch("oklch(0.5.5 0.13 150)")).toThrow(/not an opaque oklch color/)
    expect(() => parseOklch("oklch(0.5 0.13 15.0.5)")).toThrow(/not an opaque oklch color/)
    expect(() => parseOklch("oklch(. 0.13 150)")).toThrow(/not an opaque oklch color/)
  })

  test("a component too large to be finite is malformed, not an infinite distance", () => {
    const huge = "9".repeat(400)
    expect(() => parseOklch(`oklch(${huge} 0 0)`)).toThrow(/not an opaque oklch color/)
    expect(() => parseOklch(`oklch(0.5 ${huge} 150)`)).toThrow(/not an opaque oklch color/)
  })

  test("an alpha component is still refused", () => {
    expect(() => parseOklch("oklch(0 0 0 / 0.08)")).toThrow(/not an opaque oklch color/)
  })
})
