import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-teaches-watches-misses", () => {
  test("sim-firstperson-teaches-watches-misses", () => {
    expect(firstPerson("teaches piano")).toBe("teach piano"); expect(firstPerson("watches films")).toBe("watch films"); expect(firstPerson("misses the old crew")).toBe("miss the old crew"); expect(firstPerson("coaches kids")).toBe("coach kids");
    expect(firstPerson("is a teacher")).toBe("I'm a teacher"); expect(firstPerson("avoids crowds")).toBe("avoid crowds");
  });
});
