import { resolve } from "node:path";
import * as Schema from "effect/Schema";

export const DAY_OF_COORDINATION_TESTS = [
  {
    file: "packages/network/test/group-late-arrival.integration.test.ts",
    titles: [
      "the signed arrival turn uses current booking authority for 2 members (sent)",
      "the signed arrival turn uses current booking authority for 3 members (receipt)",
    ],
  },
  {
    file: "packages/network/test/five-cities-venues-work-intro.test.ts",
    titles: [
      "strips PII and last names while keeping safe outfit and landmark cues",
      "groups of 3-6 send a debounced digest instead of immediate per-message spam",
      "sends T-75m brief, relays 1-on-1 immediately, pivots on closure, runs no-show guard, and blocks minor relays",
    ],
  },
  {
    file: "packages/network/test/meeting-reminders.integration.test.ts",
    titles: ["the day-before reminder and day-of check-in retain their windows after restart (STOP: false)"],
  },
] as const;

const expectedTitles = DAY_OF_COORDINATION_TESTS.flatMap(test => [...test.titles]);
const readVitestReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  success: Schema.Boolean,
  testResults: Schema.Array(Schema.Struct({
    name: Schema.String,
    assertionResults: Schema.Array(Schema.Struct({ title: Schema.String, status: Schema.String })),
  })),
})));

export function verifiedDayOfCoordinationTests(json: string, cwd: string): string[] {
  const report = readVitestReport(json);
  if (!report.success) return [];
  return DAY_OF_COORDINATION_TESTS.flatMap(({ file, titles }) => {
    const assertions = report.testResults
      .filter(suite => suite.name === resolve(cwd, file))
      .flatMap(suite => suite.assertionResults);
    return titles.filter(title => assertions.some(check => check.title === title && check.status === "passed"));
  });
}

export function hasDayOfCoordinationTests(tests: unknown): boolean {
  return Array.isArray(tests) && tests.length === expectedTitles.length &&
    expectedTitles.every(title => tests.includes(title));
}
