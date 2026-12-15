import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-capitalised", () => {
  test("sim-firstperson-capitalised", () => {
    { expect(firstPerson("Is going through a move and hasn't settled")).toBe("I'm going through a move and haven't settled"); expect(firstPerson("Has two kids")).toBe("I have two kids"); }
    { expect(firstPerson("is going through a move")).toBe("I'm going through a move"); }
  });
});
