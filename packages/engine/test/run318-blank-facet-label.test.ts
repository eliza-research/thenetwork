import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("blank-facet-label", () => {
  test("blank-facet-label", () => {
    expect(label({ scope: "shareable", value: ". runs every morning", tags: [] } as never)).toBeUndefined();
    expect(label({ scope: "shareable", value: "Runs every morning. Daily", tags: [] } as never)).toBe("Runs every morning");
    expect(label({ scope: "shareable", value: "x", tags: ["runner"] } as never)).toBe("runner");
  });
});
