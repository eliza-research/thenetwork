import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-composts-mulches", () => {
  test("sim-firstperson-composts-mulches", () => {
    expect(firstPerson("composts on weekends")).toBe("compost on weekends"); expect(firstPerson("is calm and mulches daily")).toBe("I'm calm and mulch daily"); expect(firstPerson("mulches the bed, composts the leaves")).toBe("mulch the bed, compost the leaves");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells composts and mulches")).toBe("sells composts and mulches"); expect(firstPerson("keeps two mulches")).toBe("keeps two mulches");
  });
});
