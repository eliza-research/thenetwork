import * as Schema from "effect/Schema";

export const MARKETING_BUDGET_CHECKS = [
  "LT-MKT-06 applies configured limits and model failover through authenticated ticks",
  "LT-MKT-06 concurrent authenticated ticks share MARKETING_DAILY_TOKEN_CAP across agents",
  "LT-MKT-06 concurrent authenticated ticks share MARKETING_DAILY_COST_CAP_MICROS across agents",
] as const;

const readVitestReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  testResults: Schema.Array(Schema.Struct({
    assertionResults: Schema.Array(Schema.Struct({ title: Schema.String, status: Schema.String })),
  })),
})));

export function verifiedMarketingBudgetChecks(report: string): string[] {
  const data = readVitestReport(report);
  const passed = data.testResults.flatMap(suite => suite.assertionResults)
    .filter(check => check.status === "passed")
    .map(check => check.title);
  if (!data.success || !hasMarketingBudgetChecks(passed)) {
    throw new Error("The report did not pass all three named authenticated Marketing budget checks.");
  }
  return passed;
}

export function hasMarketingBudgetChecks(checks: unknown): boolean {
  return Array.isArray(checks) && checks.length === MARKETING_BUDGET_CHECKS.length &&
    MARKETING_BUDGET_CHECKS.every(check => checks.includes(check));
}
