import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("plat-local-negated-tag", () => {
  test("plat-local-negated-tag", () => {
    expect(parameterizeLocalExchangeUrl("https://www.taskrabbit.com/", { city: "nyc" as never, publicTags: ["not_cleaning"] })).not.toContain("cleaning");
    expect(parameterizeLocalExchangeUrl("https://www.taskrabbit.com/", { city: "nyc" as never, publicTags: ["house_cleaning"] })).toContain("cleaning");
    expect(parameterizeLocalExchangeUrl("https://www.upwork.com/", { city: "nyc" as never, publicTags: ["not_cleaning"] })).not.toContain("cleaning"); expect(parameterizeLocalExchangeUrl("https://www.taskrabbit.com/", { city: "nyc" as never, publicTags: ["not cleaning"] })).not.toContain("cleaning");
  });
});
