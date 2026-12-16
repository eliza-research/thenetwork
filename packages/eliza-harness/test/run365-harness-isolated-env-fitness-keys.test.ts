import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-fitness-keys", () => {
  test("harness-isolated-env-fitness-keys", () => {
    const env = isolatedEnv({ STRAVA_ACCESS_TOKEN: "x", FITBIT_ACCESS_TOKEN: "x", GARMIN_API_KEY: "x", WHOOP_API_KEY: "x", PELOTON_API_KEY: "x", KEEP_ME: "yes" }); expect(env["STRAVA_ACCESS_TOKEN"]).toBeUndefined(); expect(env["FITBIT_ACCESS_TOKEN"]).toBeUndefined(); expect(env["GARMIN_API_KEY"]).toBeUndefined(); expect(env["WHOOP_API_KEY"]).toBeUndefined(); expect(env["PELOTON_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
