import { describe, expect, test } from "vitest";
import { trajectoryBlobStoreFromEnv } from "../src/trajectory/blob-store.ts";

describe("core-trajectory-env-mode-case", () => {
  test("core-trajectory-env-mode-case", () => {
    expect(trajectoryBlobStoreFromEnv({ TRAJECTORY_STORAGE: "Memory" }).kind).toBe("memory");
    expect(trajectoryBlobStoreFromEnv({ TRAJECTORY_STORAGE: "LOCAL", PLATFORM_ENV: "dev" }).kind).toBe("local");
    expect(() => trajectoryBlobStoreFromEnv({ TRAJECTORY_STORAGE: "bogus" })).toThrow("must be one of");
  });
});
