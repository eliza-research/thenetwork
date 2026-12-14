import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("eng-label-emoji-slice", () => {
  test("eng-label-emoji-slice", () => {
    const text = label({ scope: "shareable", tags: [], value: "\u{1F600}".repeat(41) } as never)!; expect([...text]).toHaveLength(40); expect(text.endsWith("\u{1F600}")).toBe(true);
    expect(label({ scope: "shareable", tags: [], value: "chess, hiking" } as never)).toBe("chess");
  });
});
