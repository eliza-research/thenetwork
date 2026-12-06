// spec/marketingDevice.md, "Story: Protect attached phones from battery, thermal, and warm-up abuse"
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  canAcquireDeviceLeaseSafe,
  canDispatchDeviceStep,
  canExecuteDeviceAction,
  deviceBatterySafe,
  deviceLeaseDurationAndCarrierSafe,
  deviceLeaseMaxSeconds,
  warmupDailyCap,
} from "../../../packages/core/src/generated/marketingDevice.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import { MemoryMarketingStore } from "../src/store.ts";

describe("marketing device safety: battery, thermal, warm-up ramp, takeover, and lease bounds", () => {
  test("battery/thermal envelope, monotone warm-up ramp, and execution/takeover/lease preconditions enforce exact boundaries", () => {
    expect(deviceBatterySafe(34, 30)).toBe(false);
    expect(deviceBatterySafe(35, 0)).toBe(true);
    expect(deviceBatterySafe(80, 41)).toBe(true);
    expect(deviceBatterySafe(81, 30)).toBe(false);
    expect(deviceBatterySafe(55, -1)).toBe(false);
    expect(deviceBatterySafe(55, 42)).toBe(false);

    const expectedCaps = [
      [0, 0], [1, 5], [3, 5], [4, 12], [7, 12], [8, 25], [14, 25], [15, 50], [30, 50], [31, 80],
    ] as const;
    for (const [day, cap] of expectedCaps) {
      expect(warmupDailyCap(day), `day ${day}`).toBe(cap);
    }

    // Happy path and each individual blocking precondition.
    expect(canExecuteDeviceAction(true, false, 60, 32, 4, 1, false, false)).toBe(true);
    expect(canExecuteDeviceAction(true, false, 60, 32, 5, 1, false, false)).toBe(false); // at daily cap
    expect(canExecuteDeviceAction(false, false, 60, 32, 0, 1, false, false)).toBe(false); // offline
    expect(canExecuteDeviceAction(true, true, 60, 32, 0, 1, false, false)).toBe(false); // leased by other
    expect(canExecuteDeviceAction(true, false, 60, 32, 0, 1, true, false)).toBe(false); // lockdown
    expect(canExecuteDeviceAction(true, false, 60, 32, 0, 1, false, true)).toBe(false); // target STOPped

    expect(canDispatchDeviceStep(true, false, false, 60, 32, 0, 1, false, false)).toBe(true);
    expect(canDispatchDeviceStep(true, false, true, 60, 32, 0, 1, false, false)).toBe(false); // needs takeover

    expect(deviceLeaseMaxSeconds).toBe(300);
    expect(deviceLeaseDurationAndCarrierSafe(0, false)).toBe(false);
    expect(deviceLeaseDurationAndCarrierSafe(300, false)).toBe(true);
    expect(deviceLeaseDurationAndCarrierSafe(301, false)).toBe(false);
    expect(deviceLeaseDurationAndCarrierSafe(60, true)).toBe(false);
    expect(canAcquireDeviceLeaseSafe(true, false, false, 60, 32, 0, 5, false, false, 120, false)).toBe(true);
    expect(canAcquireDeviceLeaseSafe(true, false, false, 60, 32, 0, 5, false, false, 120, true)).toBe(false);
  });

  test("DeviceBridge and MemoryMarketingStore block unsafe battery, thermal, leased, STOPped, takeover, and VoIP SIM devices", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 22, 12, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const bridge = new DeviceBridge({ clock, env: { MARKETING_ENV: "dev" } });

    const dev = await store.upsertDevice({
      id: "safe-dev-1",
      label: "Pixel Safe",
      platform: "android",
      serialOrUdid: "ser-safe-1",
      simCarrier: "T-Mobile",
      batteryPct: 60,
      tempC: 30,
      warmupDay: 1,
      status: "online",
    });

    const lowBattery = await bridge.executeDeviceAction(
      { ...dev, batteryPct: 30 },
      { kind: "tap", x: 10, y: 10 },
      { leaseHolder: "worker-a", lockdown: false, targetStopped: false, dryRun: true },
    );
    expect(lowBattery.ok).toBe(false);

    const hotDevice = await bridge.executeDeviceAction(
      { ...dev, tempC: 43 },
      { kind: "tap", x: 10, y: 10 },
      { leaseHolder: "worker-a", lockdown: false, targetStopped: false, dryRun: true },
    );
    expect(hotDevice.ok).toBe(false);

    const stoppedTarget = await bridge.executeDeviceAction(
      dev,
      { kind: "tap", x: 10, y: 10 },
      { leaseHolder: "worker-a", lockdown: false, targetStopped: true, dryRun: true },
    );
    expect(stoppedTarget.ok).toBe(false);

    const takeoverDevice = await bridge.executeDeviceAction(
      { ...dev, status: "needs_takeover" },
      { kind: "tap", x: 10, y: 10 },
      { leaseHolder: "worker-a", lockdown: false, targetStopped: false, dryRun: true },
    );
    expect(takeoverDevice.ok).toBe(false);

    const leased = await store.acquireDeviceLease(dev.id, "worker-a", 120_000);
    expect(leased.leaseHolder).toBe("worker-a");
    await expect(store.acquireDeviceLease(dev.id, "worker-b", 120_000)).rejects.toThrow();

    const voipDev = await store.upsertDevice({
      id: "voip-dev-1",
      label: "VoIP Phone",
      platform: "android",
      serialOrUdid: "ser-voip-2",
      simCarrier: "Google Voice VoIP",
      batteryPct: 60,
      tempC: 30,
      warmupDay: 5,
      status: "online",
    });
    await expect(store.acquireDeviceLease(voipDev.id, "worker-a", 60_000)).rejects.toThrow(/voip/i);
  });
});
