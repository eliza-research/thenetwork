import { expect, test } from "vitest"
import { syncDoc } from "../generate.ts"
import type { Tokens } from "../tokens.ts"

const tokens = {
  color: { light: { background: "oklch(1 0 0)" }, dark: {} },
  motion: { duration: {}, ease: {} },
  radius: "1rem",
  font: { sans: "sans", mono: "mono" },
} as unknown as Tokens

test("an end marker mentioned in prose before the table does not close it", () => {
  const doc = [
    "The table below ends at <!-- tokens:end -->.",
    "<!-- tokens:start -->",
    "old",
    "<!-- tokens:end -->",
    "after",
    "",
  ].join("\n")
  const synced = syncDoc(doc, tokens)
  expect(synced).toContain("The table below ends at <!-- tokens:end -->.")
  expect(synced).toContain("| `background` | oklch(1 0 0) | — |")
  expect(synced).not.toContain("\nold\n")
  expect(synced.endsWith("<!-- tokens:end -->\nafter\n")).toBe(true)
})

test("a document with no closing marker still refuses", () => {
  expect(() => syncDoc("<!-- tokens:start -->\nold\n", tokens)).toThrow("design.md needs")
})
