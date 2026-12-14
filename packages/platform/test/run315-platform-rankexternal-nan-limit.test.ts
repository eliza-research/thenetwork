import { describe, expect, test } from "vitest";
import { rankExternalRecommendations } from "../src/external-recs/composite.ts";

describe("platform-rankexternal-nan-limit", () => {
  test("platform-rankexternal-nan-limit", () => {
    expect(rankExternalRecommendations([{ id: "x" } as never], {} as never, 0, Number.NaN)).toHaveLength(0);
  });
});
