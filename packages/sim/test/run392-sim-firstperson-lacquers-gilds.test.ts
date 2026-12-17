import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-lacquers-gilds", () => {
  test("sim-firstperson-lacquers-gilds", () => {
    expect(firstPerson("lacquers on weekends")).toBe("lacquer on weekends"); expect(firstPerson("is calm and gilds daily")).toBe("I'm calm and gild daily"); expect(firstPerson("gilds the frame, lacquers the box")).toBe("gild the frame, lacquer the box");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells gilds and lacquers")).toBe("sells gilds and lacquers"); expect(firstPerson("lacquers are on sale")).toBe("lacquers are on sale"); expect(firstPerson("has gilds and lacquers")).toBe("I have gilds and lacquers");
  });
});
