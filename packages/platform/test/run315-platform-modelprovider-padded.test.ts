import { describe, expect, test } from "vitest";
import { modelProviderFacts } from "../src/env.ts";

describe("platform-modelprovider-padded", () => {
  test("platform-modelprovider-padded", () => {
    expect(modelProviderFacts({ JUDGE_PROVIDER: " surplus ", RECOMMENDER_PROVIDER: "surplus", SURPLUS_API_KEY: "k" } as never).unknown).toBe(false);
  });
});
