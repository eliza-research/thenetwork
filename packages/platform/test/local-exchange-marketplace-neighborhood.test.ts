import { describe, expect, test } from "vitest";
import { validateExternalUrl } from "@thenetwork/core";
import { parameterizeLocalExchangeUrl } from "../src/external-recs/local-exchange.ts";

describe("parameterizeLocalExchangeUrl marketplace neighborhood", () => {
  test("facebook marketplace search keeps the member neighborhood beside the search terms", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://www.facebook.com/marketplace/nyc/search/?query=studio",
      {
        city: "nyc",
        category: "items",
        neighborhood: "Williamsburg",
        maxBudgetCents: 50_000,
        publicTags: ["interest:studio"],
      },
    );
    const url = new URL(parameterized);
    expect(url.searchParams.get("query")).toBe("studio Williamsburg");
    expect(url.searchParams.get("maxPrice")).toBe("500");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("facebook marketplace landing becomes a neighborhood search when no terms were given", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://www.facebook.com/marketplace/nyc/",
      { city: "nyc", category: "items", neighborhood: "Williamsburg" },
    );
    const url = new URL(parameterized);
    expect(url.pathname).toBe("/marketplace/nyc/search/");
    expect(url.searchParams.get("query")).toBe("Williamsburg");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("offerup search keeps the member neighborhood beside the search terms", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://offerup.com/search?q=studio",
      {
        city: "nyc",
        category: "items",
        neighborhood: "Williamsburg",
        maxBudgetCents: 50_000,
        publicTags: ["interest:studio"],
      },
    );
    const url = new URL(parameterized);
    expect(url.searchParams.get("q")).toBe("studio Williamsburg");
    expect(url.searchParams.get("price_max")).toBe("500");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("offerup explore becomes a terms and neighborhood search", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://offerup.com/explore/k/1",
      {
        city: "nyc",
        category: "items",
        neighborhood: "Williamsburg",
        publicTags: ["interest:studio"],
      },
    );
    const url = new URL(parameterized);
    expect(url.pathname).toBe("/search");
    expect(url.searchParams.get("q")).toBe("studio Williamsburg");
    expect(validateExternalUrl(parameterized)).toBe(parameterized);
  });

  test("neighborhood is not duplicated when the query already names it", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://www.facebook.com/marketplace/nyc/search/?query=williamsburg+studio",
      { city: "nyc", neighborhood: "Williamsburg" },
    );
    expect(new URL(parameterized).searchParams.get("query")).toBe(
      "williamsburg studio",
    );
  });

  test("offerup explore category paths are not rewritten to search", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://offerup.com/explore/furniture/1",
      {
        city: "nyc",
        category: "items",
        neighborhood: "Williamsburg",
        publicTags: ["interest:studio"],
      },
    );
    const url = new URL(parameterized);
    expect(url.pathname).toBe("/explore/furniture/1");
    expect(url.searchParams.get("q")).toBeNull();
  });

  test("marketplace and offerup item paths stay untouched", () => {
    const facebook = parameterizeLocalExchangeUrl(
      "https://www.facebook.com/marketplace/item/1234567890/",
      { city: "nyc", category: "items", neighborhood: "Williamsburg" },
    );
    expect(new URL(facebook).pathname).toBe("/marketplace/item/1234567890/");
    expect(new URL(facebook).searchParams.get("query")).toBeNull();
    const offerup = parameterizeLocalExchangeUrl(
      "https://offerup.com/item/detail/1234567890/",
      { city: "nyc", category: "items", neighborhood: "Williamsburg" },
    );
    expect(new URL(offerup).pathname).toBe("/item/detail/1234567890/");
    expect(new URL(offerup).searchParams.get("q")).toBeNull();
  });

  test("neighborhood is not duplicated when the search terms already name it", () => {
    const parameterized = parameterizeLocalExchangeUrl(
      "https://offerup.com/explore/k/1",
      {
        city: "nyc",
        category: "items",
        neighborhood: "Williamsburg",
        publicTags: ["interest:williamsburg", "interest:studio"],
      },
    );
    expect(new URL(parameterized).searchParams.get("q")).toBe("williamsburg studio");
  });
});
