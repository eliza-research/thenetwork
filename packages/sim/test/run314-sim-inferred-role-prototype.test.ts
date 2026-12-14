import { describe, expect, test } from "vitest";
import { inferredRole } from "../src/sources.ts";

describe("sim-inferred-role-prototype", () => {
  test("sim-inferred-role-prototype", () => {
    expect(inferredRole({ hidden: { skills: ["constructor"], interests: [] } } as never).occupation).toBe("office manager");
    expect(inferredRole({ hidden: { skills: ["design"], interests: [] } } } as never).occupation).toBe("product designer");
  });
});
