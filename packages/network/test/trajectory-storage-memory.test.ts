import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { createTrajectorySystem } from "../service/trajectory.ts";

describe("trajectory storage selection", () => {
  test("an explicit memory store stays in memory in dev", async () => {
    const trajectory = await createTrajectorySystem({
      clock: new SimClock(0),
      env: { PLATFORM_ENV: "dev", TRAJECTORY_STORAGE: "memory" },
      registerGlobal: false,
    });
    try {
      expect(trajectory.driver).toBe("memory");
    } finally {
      await trajectory.shutdown();
    }
  });

  test("the unset-storage dev default honours defaultLocalDir", async () => {
    const trajectory = await createTrajectorySystem({
      clock: new SimClock(0),
      env: { PLATFORM_ENV: "dev" },
      registerGlobal: false,
      defaultLocalDir: "runs/trajectories-custom",
    });
    try {
      expect(trajectory.driver).toBe("local");
    } finally {
      await trajectory.shutdown();
    }
  });

  test("the dev default still uses the local store", async () => {
    const trajectory = await createTrajectorySystem({
      clock: new SimClock(0),
      env: { PLATFORM_ENV: "dev" },
      registerGlobal: false,
    });
    try {
      expect(trajectory.driver).toBe("local");
    } finally {
      await trajectory.shutdown();
    }
  });
});
