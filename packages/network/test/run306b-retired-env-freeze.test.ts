import { describe, expect, test } from "vitest";
import { RETIRED_ENV } from "../service/service.ts";

describe("retired env names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(RETIRED_ENV)).toBe(true);
  });
});
