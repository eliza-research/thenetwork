import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-works-lives", () => {
  test("sim-firstperson-works-lives", () => {
    { expect(firstPerson("is a nurse and works nights")).toBe("I'm a nurse and work nights"); expect(firstPerson("lives in Brooklyn and speaks Spanish")).toBe("live in Brooklyn and speak Spanish"); expect(firstPerson("plays guitar and has two kids")).toBe("play guitar and have two kids"); }
    { expect(firstPerson("is going through a move and doesn't drive")).toBe("I'm going through a move and don't drive"); }
  });
});
