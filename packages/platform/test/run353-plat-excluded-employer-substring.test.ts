import { describe, expect, test } from "vitest";
import { filterExcludedEmployers } from "../src/external-recs/career.ts";

describe("plat-excluded-employer-substring", () => {
  test("plat-excluded-employer-substring", () => {
    const item = (title: string) => ({ title, summary: "", url: "https://example.com" }) as never;
    expect(filterExcludedEmployers([item("Metadata engineer")], ["meta"]).length).toBe(1);
    expect(filterExcludedEmployers([item("Engineer at Meta")], ["meta"]).length).toBe(0);
  });
});
