import { describe, expect, it } from "vitest";
import {
  AnalyticsEngine,
  K_ANONYMITY_FLOOR,
  SimClock,
  type FunnelEvent,
} from "../src/index.ts";

const START = Date.UTC(2026, 9, 5, 12, 0, 0);

function teenVisitEvents(): FunnelEvent[] {
  return [0, 1, 2].map(i => ({
    eventId: `ev_teen_${i}`,
    occurredAt: START,
    appId: "friends",
    city: "nyc",
    stage: "site_visit",
    actorKey: `teen_${i}`,
    ageBand: "13-17",
  }));
}

describe("analytics funnel suppression", () => {
  it("keeps the k-anonymity floor when kFloor is NaN", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START) });
    engine.ingestEvents(teenVisitEvents());

    const funnel = engine.computeFunnel({
      appId: "friends",
      ageBand: "13-17",
      kFloor: Number.NaN,
    });

    expect(funnel.kFloor).toBe(K_ANONYMITY_FLOOR);
    expect(funnel.steps[2]?.suppressed).toBe(true);
    expect(funnel.steps[2]?.count).toBe(0);
  });

  it("keeps the k-anonymity floor when kFloor is -Infinity", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START) });
    engine.ingestEvents(teenVisitEvents());

    const funnel = engine.computeFunnel({
      appId: "friends",
      ageBand: "13-17",
      kFloor: Number.NEGATIVE_INFINITY,
    });

    expect(funnel.kFloor).toBe(K_ANONYMITY_FLOOR);
    expect(funnel.steps[2]?.suppressed).toBe(true);
    expect(funnel.steps[2]?.count).toBe(0);
  });

  it("keeps suppressing everything when kFloor is +Infinity", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START) });
    engine.ingestEvents(teenVisitEvents());

    const funnel = engine.computeFunnel({
      appId: "friends",
      ageBand: "13-17",
      kFloor: Number.POSITIVE_INFINITY,
    });

    expect(funnel.kFloor).toBe(Number.POSITIVE_INFINITY);
    expect(funnel.steps[2]?.suppressed).toBe(true);
    expect(funnel.steps[2]?.count).toBe(0);
  });
});
