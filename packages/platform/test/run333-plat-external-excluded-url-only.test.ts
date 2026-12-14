import { describe, expect, test } from "vitest";
import { filterExcludedEmployers } from "../src/external-recs/career.ts";

describe("plat-external-excluded-url-only", () => {
  test("plat-external-excluded-url-only", () => {
    const item = { title: "Design meetup", summary: "Talks and demos", venue: "Hall", url: "https://example.com/acme" } as never; expect(filterExcludedEmployers([item], ["acme"])).toEqual([item]);
    const named = { title: "Acme hiring night", summary: "Roles", venue: "Hall", url: "https://example.com/x" } as never; expect(filterExcludedEmployers([named], ["acme"])).toEqual([]);
  });
});
