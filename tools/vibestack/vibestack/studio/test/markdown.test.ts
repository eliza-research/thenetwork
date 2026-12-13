import { describe, expect, test } from "vitest"
import { textOf } from "../src/markdown.ts"

const outline = (body: string) => ({
  title: "Spec",
  body: "",
  counter: 2,
  stories: [{ id: 1, title: "Story", body, origin: "", rules: [] }],
})

describe("textOf tidy", () => {
  test("ends the text with one newline when the last body has none", () => {
    expect(textOf(outline("Body without a final newline"), true)).toBe(
      "# Spec\n\n## Story\nBody without a final newline\n",
    )
  })

  test("collapses trailing blank lines to one newline and leaves untidy text alone", () => {
    expect(textOf(outline("Body\n\n\n"), true)).toBe("# Spec\n\n## Story\nBody\n")
    expect(textOf(outline("Body"))).toBe("# Spec\n## Story\nBody")
  })
})
