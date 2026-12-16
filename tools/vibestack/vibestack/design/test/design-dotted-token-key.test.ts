import { expect, test } from "vitest"
import { colorNames, parseTokens } from "../tokens.ts"

test("a dotted token key is refused, not silently dropped from the CSS", () => {
  const required = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0.1 200)"]))
  const minimal = {
    color: { light: { ...required }, dark: { ...required } },
    radius: "0.5rem",
    font: { sans: "sans-serif", mono: "monospace" },
  }
  expect(() => parseTokens({ ...minimal, "shadow.card": "0 1px 2px black" })).toThrow(/unknown token path: shadow\.card/)
  expect(() => parseTokens({ ...minimal, shadow: { "card.lift": "0 1px 2px black" } })).toThrow(/unknown token path: shadow\.card\.lift/)
  // The nested spelling is the token, and it is kept.
  expect(parseTokens({ ...minimal, shadow: { card: "0 1px 2px black" } }).shadow.card).toBe("0 1px 2px black")
})
