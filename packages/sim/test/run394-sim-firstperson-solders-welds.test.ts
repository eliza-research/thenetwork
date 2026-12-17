import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-solders-welds", () => {
  test("sim-firstperson-solders-welds", () => {
    expect(firstPerson("solders on weekends")).toBe("solder on weekends"); expect(firstPerson("is calm and welds daily")).toBe("I'm calm and weld daily"); expect(firstPerson("welds the frame, solders the board")).toBe("weld the frame, solder the board");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells welds and solders")).toBe("sells welds and solders"); expect(firstPerson("solders are on sale")).toBe("solders are on sale"); expect(firstPerson("has welds and solders")).toBe("I have welds and solders");
  });
});
