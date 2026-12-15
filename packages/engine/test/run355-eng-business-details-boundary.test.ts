import { describe, expect, test } from "vitest";
import { isBusinessJobDetails, isBusinessSearchDetails } from "../src/packs/business/schema.ts";

describe("eng-business-details-boundary", () => {
  test("eng-business-details-boundary", () => {
    expect(isBusinessSearchDetails("peon:searching")).toBe(false);
    expect(isBusinessSearchDetails("peon:search")).toBe(true);
    expect(isBusinessSearchDetails(" Business:Search ")).toBe(true);
    expect(isBusinessJobDetails("peon:job_type:full_time")).toBe(false);
  });
});
