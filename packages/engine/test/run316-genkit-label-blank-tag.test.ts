import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("genkit-label-blank-tag", () => {
  test("genkit-label-blank-tag", () => {
    expect(label({ scope: "shareable", tags: ["", " chess "], value: "Plays chess" } as never)).toBe("chess");
    expect(label({ scope: "shareable", tags: [], value: ", Plays chess" } as never)).toBe("Plays chess");
  });
});
