import { describe, expect, test } from "vitest";
import { SERVICE_FAULT_PATHS } from "../src/index.ts";

describe("service fault paths", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SERVICE_FAULT_PATHS)).toBe(true);
    expect(Object.isFrozen(SERVICE_FAULT_PATHS.social)).toBe(true);
  });
});
