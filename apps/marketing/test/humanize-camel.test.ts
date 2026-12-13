import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize camelCase", () => {
  test("camel and acronym boundaries split", () => {
    expect(humanize("dailyBudget")).toBe("Daily Budget");
    expect(humanize("budgetUSD")).toBe("Budget USD");
    expect(humanize("daily_budget")).toBe("Daily Budget");
    expect(humanize("api")).toBe("API");
  });
});
