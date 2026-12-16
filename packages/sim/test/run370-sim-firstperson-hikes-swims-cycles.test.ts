import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-hikes-swims-cycles", () => {
  test("sim-firstperson-hikes-swims-cycles", () => {
    expect(firstPerson("hikes on weekends")).toBe("hike on weekends"); expect(firstPerson("swims at dawn")).toBe("swim at dawn"); expect(firstPerson("cycles to work")).toBe("cycle to work"); expect(firstPerson("rows on the river")).toBe("row on the river");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("limits sugar")).toBe("limits sugar");
  });
});
