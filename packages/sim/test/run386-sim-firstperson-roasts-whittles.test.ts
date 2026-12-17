import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-roasts-whittles", () => {
  test("sim-firstperson-roasts-whittles", () => {
    expect(firstPerson("roasts on weekends")).toBe("roast on weekends"); expect(firstPerson("is calm and whittles daily")).toBe("I'm calm and whittle daily"); expect(firstPerson("whittles the stick, roasts the squash")).toBe("whittle the stick, roast the squash");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells pans and whittles")).toBe("sells pans and whittles"); expect(firstPerson("keeps two roasts")).toBe("keeps two roasts");
  });
});
