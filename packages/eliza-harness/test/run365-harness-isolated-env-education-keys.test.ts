import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-education-keys", () => {
  test("harness-isolated-env-education-keys", () => {
    const env = isolatedEnv({ CANVAS_API_TOKEN: "x", BLACKBOARD_API_KEY: "x", MOODLE_API_TOKEN: "x", SCHOOLOGY_API_KEY: "x", GOOGLE_CLASSROOM_API_KEY: "x", KEEP_ME: "yes" }); expect(env["CANVAS_API_TOKEN"]).toBeUndefined(); expect(env["BLACKBOARD_API_KEY"]).toBeUndefined(); expect(env["MOODLE_API_TOKEN"]).toBeUndefined(); expect(env["SCHOOLOGY_API_KEY"]).toBeUndefined(); expect(env["GOOGLE_CLASSROOM_API_KEY"]).toBeUndefined(); expect(env["KEEP_ME"]).toBe("yes"); expect(env["CI"]).toBe("1");
  });
});
