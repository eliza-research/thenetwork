import { expect, test } from "vitest"
import { syncDoc, tokensCss } from "../generate.ts"
import { colorNames, parseTokens } from "../tokens.ts"

test("a palette color named like an Object.prototype member keeps its light value in dark", () => {
  const required = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0.1 200)"]))
  const tokens = parseTokens({
    color: {
      light: { ...required, constructor: "oklch(0.6 0.1 200)", toString: "oklch(0.7 0.1 200)" },
      dark: { ...required },
    },
    radius: "0.5rem",
    font: { sans: "sans-serif", mono: "monospace" },
  })
  const css = tokensCss(tokens)
  // Set in :root and .light only; .dark and a dark system inherit the light value,
  // exactly like any other palette color the dark theme does not override.
  expect(css.match(/--constructor: [^;]+;/g)).toEqual([
    "--constructor: oklch(0.6 0.1 200);",
    "--constructor: oklch(0.6 0.1 200);",
  ])
  expect(css.match(/--toString: [^;]+;/g)).toEqual([
    "--toString: oklch(0.7 0.1 200);",
    "--toString: oklch(0.7 0.1 200);",
  ])
  expect(css).not.toContain("function")
  const doc = syncDoc("<!-- tokens:start -->\n<!-- tokens:end -->\n", tokens)
  expect(doc).toContain("| `constructor` | oklch(0.6 0.1 200) | — |")
  expect(doc).toContain("| `toString` | oklch(0.7 0.1 200) | — |")
})
