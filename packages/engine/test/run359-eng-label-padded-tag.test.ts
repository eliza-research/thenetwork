import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("eng-label-padded-tag", () => {
  test("eng-label-padded-tag", () => {
    expect(label({ scope: "shareable", tags: [" hiking "], value: "trails" } as never)).toBe("hiking");
  });
});
