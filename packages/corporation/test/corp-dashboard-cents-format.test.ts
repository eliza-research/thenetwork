import { describe, expect, test } from "vitest";
import { formatCorpDashboard, runCorpDemoSimulation } from "../src/cli.ts";

describe("corp dashboard cents format", () => {
  test("fractional and non-finite cents print as whole cents", async () => {
    const summary = await runCorpDemoSimulation({ days: 1, seed: 1, scenario: "base" });
    summary.treasury.cashCents = 12345.6;
    expect(formatCorpDashboard(summary)).toContain("Cash Balance     : $123.46");
    summary.treasury.cashCents = NaN;
    const nan = formatCorpDashboard(summary);
    expect(nan).toContain("Cash Balance     : $0.00");
    expect(nan).not.toContain("NaN");
    summary.treasury.cashCents = -50.4;
    expect(formatCorpDashboard(summary)).toContain("Cash Balance     : -$0.50");
  });

  test("plain whole cents print as before", async () => {
    const summary = await runCorpDemoSimulation({ days: 1, seed: 1, scenario: "base" });
    summary.treasury.cashCents = 123456;
    expect(formatCorpDashboard(summary)).toContain("Cash Balance     : $1,234.56");
    summary.treasury.cashCents = -0.4;
    expect(formatCorpDashboard(summary)).toContain("Cash Balance     : $0.00");
  });
});
