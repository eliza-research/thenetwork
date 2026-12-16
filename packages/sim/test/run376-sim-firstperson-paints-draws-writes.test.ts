import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-paints-draws-writes", () => {
  test("sim-firstperson-paints-draws-writes", () => {
    expect(firstPerson("paints on weekends")).toBe("paint on weekends"); expect(firstPerson("is kind and draws daily")).toBe("I'm kind and draw daily"); expect(firstPerson("writes poetry, paints murals")).toBe("write poetry, paint murals");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells paints at markets")).toBe("sells paints at markets"); expect(firstPerson("limits sugar")).toBe("limits sugar");
    expect(firstPerson("sells brushes and paints")).toBe("sells brushes and paints");
  });
});
