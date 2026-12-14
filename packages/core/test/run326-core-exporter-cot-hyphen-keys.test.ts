import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("core-exporter-cot-hyphen-keys", () => {
  test("core-exporter-cot-hyphen-keys", () => {
    const out = sanitizeCleanRoomOutcomes({ outcomeLabel: { "chain-of-thought": "secret", "raw-chat": "hi", score: 1 } });
    expect(out.outcomes).toEqual({ outcomeLabel: { score: 1 } });
    expect(out.strippedCotKeys).toContain("chain-of-thought");
  });
});
