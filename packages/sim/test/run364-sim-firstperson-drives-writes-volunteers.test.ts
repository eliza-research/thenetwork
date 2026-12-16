import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-drives-writes-volunteers", () => {
  test("sim-firstperson-drives-writes-volunteers", () => {
    expect(firstPerson("drives a bus and writes poetry")).toBe("drive a bus and write poetry"); expect(firstPerson("volunteers at the shelter and studies Spanish")).toBe("volunteer at the shelter and study Spanish"); expect(firstPerson("dances salsa and cooks ramen")).toBe("dance salsa and cook ramen");
    expect(firstPerson("is going through a move and doesn't drive")).toBe("I'm going through a move and don't drive");
  });
});
