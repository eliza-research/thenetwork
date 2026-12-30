import { describe, expect, it } from "vitest";
import { trajectoryBlobStoreFromEnv } from "../src/trajectory/blob-store.ts";

describe("trajectoryBlobStoreFromEnv production declaration", () => {
  it("defaults to r2 when NODE_ENV=production and PLATFORM_ENV is absent", () => {
    const store = trajectoryBlobStoreFromEnv({
      NODE_ENV: "production",
      TRAJECTORY_R2_ACCOUNT_ID: "acct-123",
      TRAJECTORY_R2_BUCKET: "traj-bucket",
      TRAJECTORY_R2_ACCESS_KEY_ID: "k",
      TRAJECTORY_R2_SECRET_ACCESS_KEY: "s",
    });
    expect(store.kind).toBe("r2");
  });

  it("refuses explicit local storage when NODE_ENV=production", () => {
    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "local",
        NODE_ENV: "production",
      }),
    ).toThrow(/TRAJECTORY_STORAGE=local is refused when PLATFORM_ENV is set and not dev, or when NODE_ENV=production/);
    expect(() =>
      trajectoryBlobStoreFromEnv({
        TRAJECTORY_STORAGE: "local",
        PLATFORM_ENV: "dev",
        NODE_ENV: "production",
      }),
    ).toThrow(/TRAJECTORY_STORAGE=local is refused when PLATFORM_ENV is set and not dev, or when NODE_ENV=production/);
  });

  it("keeps the declared-dev local default", () => {
    const store = trajectoryBlobStoreFromEnv({
      PLATFORM_ENV: "dev",
      TRAJECTORY_STORAGE: "",
      TRAJECTORY_DIR: "   ",
    });
    expect(store.kind).toBe("local");
  });
});
