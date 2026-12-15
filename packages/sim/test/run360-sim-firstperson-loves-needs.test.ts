import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-loves-needs", () => {
  test("sim-firstperson-loves-needs", () => {
    { expect(firstPerson("is new here and loves quiet plans")).toBe("I'm new here and love quiet plans"); expect(firstPerson("needs step-free venues and prefers mornings")).toBe("need step-free venues and prefer mornings"); expect(firstPerson("enjoys small groups and hates loud bars")).toBe("enjoy small groups and hate loud bars"); }
    { expect(firstPerson("is going through a move and doesn't drive")).toBe("I'm going through a move and don't drive"); }
    { expect(firstPerson("has special needs and loves quiet plans")).toBe("I have special needs and love quiet plans"); expect(firstPerson("needs step-free venues")).toBe("need step-free venues"); }
  });
});
