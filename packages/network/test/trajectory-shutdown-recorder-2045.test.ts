import { afterEach, describe, expect, it } from "vitest";
import { getGlobalTrajectoryRecorder, setGlobalTrajectoryRecorder } from "../../core/src/llm.ts";
import { createTrajectorySystem } from "../service/trajectory.ts";

describe("trajectory system shutdown", () => {
  afterEach(() => setGlobalTrajectoryRecorder(undefined));

  it("does not unregister a newer system's global recorder", async () => {
    const clock = { now: () => 0 } as never;
    const first = await createTrajectorySystem({ clock, env: {} });
    const second = await createTrajectorySystem({ clock, env: {} });
    try {
      const secondRecorder = getGlobalTrajectoryRecorder();
      expect(secondRecorder).toBeDefined();
      await first.shutdown();
      expect(getGlobalTrajectoryRecorder()).toBe(secondRecorder);
      await second.shutdown();
      expect(getGlobalTrajectoryRecorder()).toBeUndefined();
    } finally {
      await first.shutdown();
      await second.shutdown();
    }
  });
});
