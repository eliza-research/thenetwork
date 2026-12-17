import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-threshes-winnows", () => {
  test("sim-firstperson-threshes-winnows", () => {
    expect(firstPerson("threshes on weekends")).toBe("thresh on weekends"); expect(firstPerson("is calm and winnows daily")).toBe("I'm calm and winnow daily"); expect(firstPerson("winnows the grain, threshes the wheat")).toBe("winnow the grain, thresh the wheat");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("keeps two winnows")).toBe("keeps two winnows"); expect(firstPerson("threshes are on sale")).toBe("threshes are on sale"); expect(firstPerson("has winnows and threshes")).toBe("I have winnows and threshes");
  });
});
