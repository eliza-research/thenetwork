import { describe, expect, test } from "vitest";
import { isBusinessGigDetails, isBusinessJobDetails, isBusinessSearchDetails } from "../src/packs/business/schema.ts";

describe("engine-business-intent-prefix-boundary", () => {
  test("engine-business-intent-prefix-boundary", () => {
    expect(isBusinessSearchDetails("peon:searching")).toBe(false); expect(isBusinessJobDetails("peon:jobless")).toBe(false); expect(isBusinessGigDetails("peon:gigantic")).toBe(false);
    expect(isBusinessSearchDetails("peon:search")).toBe(true); expect(isBusinessJobDetails("business:job:123")).toBe(true); expect(isBusinessGigDetails("peon:gig")).toBe(true); expect(isBusinessGigDetails("peon:gig_search")).toBe(false);
  });
});
