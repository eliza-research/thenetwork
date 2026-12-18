import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

const q = (publicTags: string[]) =>
  new URL(parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", { city: "nyc", publicTags })).searchParams.get("q");

describe("parameterizeLocalExchangeUrl search terms", () => {
  test("a repeated tag does not take a second search-term slot", () => {
    expect(q(["cleaning", "cleaning", "plumbing", "electrical"])).toBe("cleaning plumbing electrical");
    expect(q(["Cleaning", "cleaning", "plumbing"])).toBe("Cleaning plumbing");
  });

  test("distinct tags keep their order and the term cap", () => {
    expect(q(["cleaning", "plumbing", "electrical", "moving"])).toBe("cleaning plumbing electrical");
    expect(q(["housing_type:sublet"])).toBe("sublet");
  });
});
