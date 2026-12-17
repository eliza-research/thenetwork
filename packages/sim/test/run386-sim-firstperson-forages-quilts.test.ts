import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-forages-quilts", () => {
  test("sim-firstperson-forages-quilts", () => {
    expect(firstPerson("forages on weekends")).toBe("forage on weekends"); expect(firstPerson("is calm and quilts daily")).toBe("I'm calm and quilt daily"); expect(firstPerson("quilts the blanket, forages the shore")).toBe("quilt the blanket, forage the shore");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells tents and quilts")).toBe("sells tents and quilts"); expect(firstPerson("keeps two quilts")).toBe("keeps two quilts");
  });
});
