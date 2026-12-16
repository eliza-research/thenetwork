import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { loadTokens } from "../project.ts"
import { colorNames } from "../tokens.ts"

test("a tokens.json saved with a UTF-8 BOM still loads", () => {
  const colors = Object.fromEntries(colorNames.map((name) => [name, "oklch(0.5 0.1 200)"]))
  const tokens = { color: { light: colors, dark: colors }, radius: "0.5rem", font: { sans: "Inter", mono: "Mono" } }
  const dir = mkdtempSync(join(tmpdir(), "tokens-bom-"))
  try {
    writeFileSync(join(dir, "tokens.json"), "\uFEFF" + JSON.stringify(tokens))
    expect(loadTokens(dir).radius).toBe("0.5rem")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
