import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-project-token-suffix", () => {
  test("harness-isolated-env-project-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", BLUEPRINTROLL_PROJECT_TOKEN: "x", MODELBRIDGE_PROJECT_TOKEN: "x", PROTOTYPEBOX_PROJECT_TOKEN: "x", TIMELINECHART_PROJECT_TOKEN: "x", TASKBOARD_PROJECT_TOKEN: "x" }); expect(env.BLUEPRINTROLL_PROJECT_TOKEN).toBeUndefined(); expect(env.MODELBRIDGE_PROJECT_TOKEN).toBeUndefined(); expect(env.PROTOTYPEBOX_PROJECT_TOKEN).toBeUndefined(); expect(env.TIMELINECHART_PROJECT_TOKEN).toBeUndefined(); expect(env.TASKBOARD_PROJECT_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PROJECT_TOKEN: "x" }).NEW_VENDOR_PROJECT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_PROJECT_TOKENARY: "x" }).NEW_VENDOR_PROJECT_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", PROJECT_TOKEN: "x" }).PROJECT_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_project_token: "x" }).vendor_project_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYPROJECT_TOKEN: "x" }).MYPROJECT_TOKEN).toBe("x");
  });
});
