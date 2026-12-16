import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-writes-paints-cooks", () => {
  test("sim-firstperson-writes-paints-cooks", () => {
    expect(firstPerson("writes on weekends")).toBe("write on weekends"); expect(firstPerson("paints at dawn")).toBe("paint at dawn"); expect(firstPerson("cooks for friends")).toBe("cook for friends"); expect(firstPerson("bakes bread")).toBe("bake bread");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("limits sugar")).toBe("limits sugar");
  });
});
