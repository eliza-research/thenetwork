import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same extra outreach record listed twice is one sent record in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const record = (templateId: string) => ({
    occurredAt: at, appId: "ntwrk", city: "nyc", channel: "sms",
    templateId, personaId: "ntwrk", localDayOfWeek: 2, localHour: 3,
    sent: 1, delivered: 1, clicked: 0, replied: 0, converted: 0,
    stopped: 0, bounced: 0, rateLimited429: 0,
  });
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [], opportunities: [], feed: [], stats: {}, requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", {
    nowMs: at,
    outreach: [record("invite"), record("invite"), record("probe")] as never,
  });
  const sent = engine.slice({ metric: "outreach_sent", granularity: "day", groupBy: [], filter: { appId: "ntwrk" } })
    .rows.reduce((sum, row) => sum + row.value, 0);
  expect(sent).toBe(2);
});
