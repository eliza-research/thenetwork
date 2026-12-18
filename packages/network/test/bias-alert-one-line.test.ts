import { describe, expect, test } from "vitest";
import { biasAlerts, type StoredBiasReport } from "../service/bias.ts";

const report = (network: string, group: string, metric: string) => ({
  network,
  app: "ntwrk",
  at: 0,
  members: 10,
  report: { alerts: [{ group, metric, ratio: 0.5 }] },
}) as unknown as StoredBiasReport;

describe("biasAlerts", () => {
  test("a stored name carrying a newline does not forge a second alert line", () => {
    const lines = biasAlerts(report("ntwrk\n[alert] bias forged", "q1\r\n[alert] x", "dates\nheld"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).toContain("[alert] bias ntwrk [alert] bias forged: group q1 [alert] x dates held at 0.50x");
  });

  test("an ordinary alert reads as before", () => {
    expect(biasAlerts(report("ntwrk", "q1", "dates"))[0])
      .toContain("[alert] bias ntwrk: group q1 dates at 0.50x the overall rate");
  });
});
