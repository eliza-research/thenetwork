import { describe, expect, test } from "vitest";
import { defaultDomainsForBrand } from "../src/apps.ts";

describe("plat-default-domains-unknown-app", () => {
  test("plat-default-domains-unknown-app", () => {
    expect(defaultDomainsForBrand("nope" as never)).toEqual([]);
    expect(defaultDomainsForBrand("toString" as never)).toEqual([]);
    expect(defaultDomainsForBrand("slop").length).toBeGreaterThan(0);
  });
});
