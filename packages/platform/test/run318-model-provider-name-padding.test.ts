import { describe, expect, test } from "vitest";
import { modelProviderFacts } from "../src/env.ts";

describe("model-provider-name-padding", () => {
  test("model-provider-name-padding", () => {
    const env = { JUDGE_PROVIDER: " surplus ", RECOMMENDER_PROVIDER: "SURPLUS", SURPLUS_API_KEY: "k" } as never;
    expect(modelProviderFacts(env)).toEqual({ modelProvider: true, unknown: false });
    expect(modelProviderFacts({ JUDGE_PROVIDER: "nope" } as never).unknown).toBe(true);
  });
});
