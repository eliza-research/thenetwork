import { describe, expect, test } from "vitest";
import { filterExcludedEmployers } from "../src/external-recs/career.ts";

describe("platform-excluded-employer-substring", () => {
  test("platform-excluded-employer-substring", () => {
    const item = (title: string) => ({ title, summary: "", url: "https://example.com" } as never);
    expect(filterExcludedEmployers([item("Party planner at Acme")], ["art"])).toHaveLength(1);
    expect(filterExcludedEmployers([item("Engineer at Art")], ["art"])).toHaveLength(0);
    expect(filterExcludedEmployers([item("Engineer at Acme")], ["acme"])).toHaveLength(0);
  });
});
