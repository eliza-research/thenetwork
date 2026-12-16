import { describe, expect, test } from "vitest";
import { wordmarkHrefOf } from "../src/components/Wordmark.tsx";

describe("ui-wordmark-padded-href", () => {
  test("ui-wordmark-padded-href", () => {
    expect(wordmarkHrefOf("  /join  ")).toBe("/join");
    expect(wordmarkHrefOf("   ")).toBe("/"); expect(wordmarkHrefOf("/join")).toBe("/join");
  });
});
