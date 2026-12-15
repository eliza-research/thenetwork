import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-verb-forms", () => {
  test("sim-firstperson-verb-forms", () => {
    { expect(firstPerson("is new here and wants quieter plans")).toBe("I'm new here and want quieter plans"); expect(firstPerson("lives nearby and isn't drinking")).toBe("live nearby and I'm not drinking"); expect(firstPerson("was away and limits late nights")).toBe("I was away and limit late nights"); }
    { expect(firstPerson("is going through a move and doesn't drive")).toBe("I'm going through a move and don't drive"); }
  });
});
