import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import { SimClock } from "../src/clock.ts";
import type { FunnelEvent } from "../src/analytics/types.ts";

const event = (actorKey: string, stage: FunnelEvent["stage"], occurredAt: number): FunnelEvent => ({
  eventId: `${actorKey}-${stage}`,
  occurredAt,
  appId: "friendship",
  city: "nyc",
  stage,
  actorKey,
});

describe("AnalyticsEngine funnel conversion", () => {
  test("actors who enter mid-funnel do not convert from stages they never reached", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(10_000), kFloor: 1 });
    engine.ingestEvents([
      event("a", "outreach_sent", 0),
      event("a", "link_click", 10),
      event("b", "link_click", 10),
      event("c", "link_click", 10),
    ]);

    const steps = engine.computeFunnel().steps;
    const outreach = steps.find(s => s.stage === "outreach_sent")!;
    const click = steps.find(s => s.stage === "link_click")!;
    expect(outreach.count).toBe(1);
    expect(click.count).toBe(3);
    expect(click.conversionFromPrev).toBe(1);
    expect(click.conversionFromStart).toBe(1);
  });

  test("an actor reaching a stage before the previous stage is not a conversion", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(10_000), kFloor: 1 });
    engine.ingestEvents([
      event("a", "outreach_sent", 100),
      event("a", "link_click", 10),
      event("b", "outreach_sent", 0),
    ]);

    const click = engine.computeFunnel().steps.find(s => s.stage === "link_click")!;
    expect(click.conversionFromPrev).toBe(0);
    expect(click.conversionFromStart).toBe(0);
  });
});
