import { expect, test } from "vitest";
import { evaluate, type NetworkMetrics } from "./ops.ts";

const config = { tickLateMs: 300_000, sendFailureRate: 0.5, sendFailureMin: 10, outboundBacklog: 100, reviewBacklog: 100, budgetWarnShare: 0.8 };
const alerts = (precision7d: { decided: number; clean: number }) => {
  const network: NetworkMetrics = {
    network: "ntwrk:nyc", app: "ntwrk", lastTickAgoMs: 0,
    backlog: { review: 0, reviewOverdue: 0, deferred: 0, outboundWaiting: 0 },
    sends24h: { attempted: 0, failed: 0, refused: 0, dryRun: 0, smsFallback: 0 },
    reviewExpired24h: 0,
    safety24h: { reports: 0, urgentReports: 0, minorAfterContact: 0, holds: 0, bans: 0 },
    smsByDay: { today: 0, yesterday: 0 },
    precision7d,
  };
  return evaluate({ networks: [network], cost: { day: "2026-12-14", totalUsd: 0, byApp: {}, budgets: [] } }, config)
    .filter(a => a.key.startsWith("precision"));
};

test("impossible precision counts do not read as a met gate", () => {
  expect(alerts({ decided: 20, clean: 25 })).toHaveLength(1);
  expect(alerts({ decided: 20, clean: -1 })).toHaveLength(1);
  expect(alerts({ decided: 20, clean: Number.NaN })).toHaveLength(1);
  expect(alerts({ decided: Number.NaN, clean: 0 })).toEqual([]);
});

test("possible precision counts keep the gate reading", () => {
  expect(alerts({ decided: 20, clean: 20 })).toEqual([]);
  expect(alerts({ decided: 20, clean: 16 })).toEqual([]);
  expect(alerts({ decided: 20, clean: 10 })).toHaveLength(1);
  expect(alerts({ decided: 19, clean: 0 })).toEqual([]);
});
