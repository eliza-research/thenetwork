import { describe, expect, test } from "vitest";
import { RUN_WORKER_FIRST, TELEMETRY_PATHS, UPDATE_HANDOFF_PATHS } from "./router.ts";

describe("router handoff/telemetry/worker-first paths", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(UPDATE_HANDOFF_PATHS)).toBe(true);
    expect(Object.isFrozen(TELEMETRY_PATHS)).toBe(true);
    expect(Object.isFrozen(RUN_WORKER_FIRST)).toBe(true);
  });
});
