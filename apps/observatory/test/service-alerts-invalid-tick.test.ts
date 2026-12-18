import { describe, expect, test } from "vitest";
import { serviceAlerts, type ServiceHealth } from "../src/sources/service.ts";

const health = (stored: number | null): ServiceHealth => ({
  channel: "blooio", matchingAllowed: true,
  lastTick: { stored, savedAt: null }, lockHolder: null,
  backlog: { outboundWaiting: 0 }, refusals: { channel: {} },
});
const now = 1_700_000_000_000;

describe("serviceAlerts invalid tick times", () => {
  test("a future tick and a NaN clock raise the tick alert", () => {
    const future = serviceAlerts(health(now + 3_600_000), now);
    expect(future.map(a => a.key)).toContain("service_tick");
    expect(future.map(a => a.key)).not.toContain("service_ok");
    const nanClock = serviceAlerts(health(now), Number.NaN);
    expect(nanClock.map(a => a.key)).toContain("service_tick");
    expect(nanClock.map(a => a.key)).not.toContain("service_ok");
  });

  test("a recent tick still reads as up and an old tick still warns", () => {
    expect(serviceAlerts(health(now - 30_000), now).map(a => a.key)).toContain("service_ok");
    const old = serviceAlerts(health(now - 10 * 60_000), now);
    expect(old.find(a => a.key === "service_tick")?.level).toBe("warn");
  });
});
