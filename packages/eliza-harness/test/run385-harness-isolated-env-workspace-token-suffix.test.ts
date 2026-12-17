import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-workspace-token-suffix", () => {
  test("harness-isolated-env-workspace-token-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", WORKBENCH_WORKSPACE_TOKEN: "x", TOOLCHEST_WORKSPACE_TOKEN: "x", DRAFTINGTABLE_WORKSPACE_TOKEN: "x", EASELSTAND_WORKSPACE_TOKEN: "x", SKETCHPAD_WORKSPACE_TOKEN: "x" }); expect(env.WORKBENCH_WORKSPACE_TOKEN).toBeUndefined(); expect(env.TOOLCHEST_WORKSPACE_TOKEN).toBeUndefined(); expect(env.DRAFTINGTABLE_WORKSPACE_TOKEN).toBeUndefined(); expect(env.EASELSTAND_WORKSPACE_TOKEN).toBeUndefined(); expect(env.SKETCHPAD_WORKSPACE_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WORKSPACE_TOKEN: "x" }).NEW_VENDOR_WORKSPACE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_WORKSPACE_TOKENARY: "x" }).NEW_VENDOR_WORKSPACE_TOKENARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", WORKSPACE_TOKEN: "x" }).WORKSPACE_TOKEN).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_workspace_token: "x" }).vendor_workspace_token).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYWORKSPACE_TOKEN: "x" }).MYWORKSPACE_TOKEN).toBe("x");
  });
});
