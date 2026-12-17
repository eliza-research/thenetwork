import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-ferments-pickles", () => {
  test("sim-firstperson-ferments-pickles", () => {
    expect(firstPerson("ferments on weekends")).toBe("ferment on weekends"); expect(firstPerson("is calm and pickles daily")).toBe("I'm calm and pickle daily"); expect(firstPerson("pickles the onions, ferments the cabbage")).toBe("pickle the onions, ferment the cabbage");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells jars and pickles")).toBe("sells jars and pickles"); expect(firstPerson("keeps two pickles")).toBe("keeps two pickles");
  });
});
