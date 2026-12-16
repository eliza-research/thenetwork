import { describe, expect, test } from "vitest";
import { classifyMessage, firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-knits-sews-gardens", () => {
  test("sim-firstperson-knits-sews-gardens", () => {
    expect(firstPerson("knits on weekends")).toBe("knit on weekends"); expect(firstPerson("sews at dawn")).toBe("sew at dawn"); expect(firstPerson("gardens for friends")).toBe("garden for friends"); expect(firstPerson("photographs birds")).toBe("photograph birds");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("limits sugar")).toBe("limits sugar");
    expect(firstPerson("takes photographs")).toBe("takes photographs");
    expect(firstPerson("sells knits")).toBe("sells knits");
    expect(firstPerson("is tired and knits on weekends")).toBe("is tired and knit on weekends");
  });
});
