import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize all-caps labels", () => {
  test("long all-caps words title-case, acronyms stay", () => {
    expect(humanize("DAILY_BUDGET")).toBe("Daily Budget");
    expect(humanize("daily_budget")).toBe("Daily Budget");
    expect(humanize("api_key")).toBe("API Key");
    expect(humanize("campaign_status")).toBe("Campaign Status");
  });
});
