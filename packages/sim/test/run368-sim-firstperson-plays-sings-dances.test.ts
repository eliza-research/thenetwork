import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-plays-sings-dances", () => {
  test("sim-firstperson-plays-sings-dances", () => {
    expect(firstPerson("plays guitar")).toBe("play guitar"); expect(firstPerson("sings in a choir")).toBe("sing in a choir"); expect(firstPerson("dances salsa")).toBe("dance salsa"); expect(firstPerson("cooks on Sundays")).toBe("cook on Sundays");
    expect(firstPerson("is a teacher")).toBe("I'm a teacher"); expect(firstPerson("avoids crowds")).toBe("avoid crowds");
    expect(firstPerson("reads plays")).toBe("read plays");
    expect(firstPerson("hires cooks")).toBe("hires cooks");
    expect(firstPerson("teaches dances")).toBe("teaches dances");
  });
});
