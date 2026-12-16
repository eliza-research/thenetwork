import { describe, expect, test } from "vitest";
import { wordmarkTextOf } from "../src/components/Wordmark.tsx";

describe("ui-wordmark-padded-text", () => {
  test("ui-wordmark-padded-text", () => {
    expect(wordmarkTextOf("  Network  ")).toBe("Network");
    expect(wordmarkTextOf("Network")).toBe("Network"); expect(wordmarkTextOf("Friends")).toBe("Friends");
  });
});
