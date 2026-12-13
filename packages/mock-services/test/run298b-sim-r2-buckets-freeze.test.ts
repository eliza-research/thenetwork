import { describe, expect, it } from "vitest";
import { buildMockServicesEnv, DEFAULT_SIM_R2_BUCKETS } from "../src/twin-env.ts";

describe("DEFAULT_SIM_R2_BUCKETS freeze", () => {
  it("the buckets are frozen and still build the sim env", () => {
    expect(Object.isFrozen(DEFAULT_SIM_R2_BUCKETS)).toBe(true);
    expect(Object.values(DEFAULT_SIM_R2_BUCKETS).every((b) => Object.isFrozen(b))).toBe(true);
    const env = buildMockServicesEnv({ baseUrl: "http://127.0.0.1:9" });
    expect(env.R2_BUCKET).toBe("sim-photos");
    expect(env.BACKUP_R2_BUCKET).toBe("sim-backups");
    expect(env.TRAJECTORY_R2_BUCKET).toBe("sim-trajectories");
  });
});
