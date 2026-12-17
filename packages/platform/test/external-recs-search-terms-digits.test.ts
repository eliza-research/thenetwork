import { describe, expect, test } from "vitest";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("local-exchange search terms keep digits", () => {
  test("a 2br housing tag searches for 2br, not br", () => {
    const url = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", {
      city: "nyc",
      publicTags: ["housing_type:2br"],
    });
    expect(new URL(url).searchParams.get("q")).toBe("2br");
  });

  test("a 3br_plus housing tag keeps its digit", () => {
    const url = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", {
      city: "nyc",
      publicTags: ["housing_type:3br_plus"],
    });
    expect(new URL(url).searchParams.get("q")).toBe("3br plus");
  });

  test("punctuation is still stripped from search terms", () => {
    const url = parameterizeLocalExchangeUrl("https://streeteasy.com/for-rent/nyc", {
      city: "nyc",
      publicTags: ["interest:rock-climbing!"],
    });
    expect(new URL(url).searchParams.get("q")).toBe("rock climbing");
  });
});
