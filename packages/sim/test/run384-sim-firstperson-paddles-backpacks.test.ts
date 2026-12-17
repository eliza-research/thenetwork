import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-paddles-backpacks", () => {
  test("sim-firstperson-paddles-backpacks", () => {
    expect(firstPerson("paddles on weekends")).toBe("paddle on weekends"); expect(firstPerson("is calm and backpacks daily")).toBe("I'm calm and backpack daily"); expect(firstPerson("backpacks the trail, paddles the bay")).toBe("backpack the trail, paddle the bay");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells paddles and backpacks")).toBe("sells paddles and backpacks"); expect(firstPerson("keeps two backpacks")).toBe("keeps two backpacks");
    expect(firstPerson("is fond of paddles and backpacks")).toBe("I'm fond of paddles and backpacks");
  });
});
