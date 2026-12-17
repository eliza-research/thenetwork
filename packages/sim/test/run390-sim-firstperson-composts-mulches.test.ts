import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-composts-mulches", () => {
  test("sim-firstperson-composts-mulches", () => {
    expect(firstPerson("composts on weekends")).toBe("compost on weekends"); expect(firstPerson("is calm and mulches daily")).toBe("I'm calm and mulch daily"); expect(firstPerson("mulches the bed, composts the leaves")).toBe("mulch the bed, compost the leaves");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells composts and mulches")).toBe("sells composts and mulches"); expect(firstPerson("keeps two mulches")).toBe("keeps two mulches");
    expect(firstPerson("has composts and mulches")).toBe("I have composts and mulches"); expect(firstPerson("composts are on sale")).toBe("composts are on sale"); expect(firstPerson("mulches are on sale")).toBe("mulches are on sale");
  });
});
