import { describe, expect, test } from "vitest";
import { headlineMarkOf } from "../src/components/Headline.tsx";

describe("ui-headline-padded-mark", () => {
  test("ui-headline-padded-mark", () => {
    expect(headlineMarkOf("  people  ")).toBe("people");
    expect(headlineMarkOf("people")).toBe("people"); expect(headlineMarkOf("friends")).toBe("friends");
  });
});
