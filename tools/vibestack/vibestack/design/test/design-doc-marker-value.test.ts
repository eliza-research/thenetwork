import { expect, test } from "vitest"
import { syncDoc } from "../generate.ts"
import { colorNames, parseTokens } from "../tokens.ts"

test("a token value naming the design.md end marker does not break the table sync", () => {
  const required = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0.1 200)"]))
  const minimal = {
    color: { light: { ...required }, dark: { ...required } },
    radius: "0.5rem",
    font: { sans: "sans-serif", mono: "monospace" },
  }
  const tokens = parseTokens({ ...minimal, font: { sans: "<!-- tokens:end -->", mono: "monospace" } })
  const doc = syncDoc("<!-- tokens:start -->\n<!-- tokens:end -->\n", tokens)
  expect(doc).toContain("| `font.sans` | &lt;!-- tokens:end --> |")
  // Syncing the generated doc again is a no-op, so `check` can pass instead of reporting it stale forever.
  expect(syncDoc(doc, tokens)).toBe(doc)
})
