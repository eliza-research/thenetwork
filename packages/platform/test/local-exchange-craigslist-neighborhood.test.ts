import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "@thenetwork/core";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("parameterizeLocalExchangeUrl craigslist neighborhood", () => {
  test("neighborhood is merged into an existing craigslist search query instead of being dropped", () => {
    // buildDeepLinksForQuery emits ?query=<search terms> whenever the query
    // has sanitized public tags, so the member neighborhood must survive
    // parameterization on top of that existing query.
    const parameterized = parameterizeLocalExchangeUrl(
      "https://newyork.craigslist.org/search/apa?query=studio",
      {
        city: "nyc",
        category: "housing_apt",
        neighborhood: "Williamsburg",
        maxBudgetCents: 300_000,
        publicTags: ["housing_type:studio"],
      },
    );
    const url = new URL(parameterized);
    expect(url.searchParams.get("query")).toBe("studio Williamsburg");
    expect(url.searchParams.get("max_price")).toBe("3000");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("neighborhood is not duplicated when the query already names it", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://newyork.craigslist.org/search/apa?query=williamsburg+studio",
      { city: "nyc", neighborhood: "Williamsburg" },
    );
    expect(new URL(parameterized).searchParams.get("query")).toBe("williamsburg studio");
  });

  test("search terms and neighborhood both reach a craigslist URL with no query yet", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://newyork.craigslist.org/search/apa",
      {
        city: "nyc",
        neighborhood: "Williamsburg",
        publicTags: ["housing_type:studio"],
      },
    );
    expect(new URL(parameterized).searchParams.get("query")).toBe("studio Williamsburg");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("neighborhood is not duplicated when the search terms already name it", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://newyork.craigslist.org/search/apa",
      {
        city: "nyc",
        neighborhood: "Williamsburg",
        publicTags: ["interest:williamsburg", "interest:studio"],
      },
    );
    expect(new URL(parameterized).searchParams.get("query")).toBe("williamsburg studio");
  });
});
