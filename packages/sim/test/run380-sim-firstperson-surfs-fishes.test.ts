import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-surfs-fishes", () => {
  test("sim-firstperson-surfs-fishes", () => {
    expect(firstPerson("surfs on weekends")).toBe("surf on weekends"); expect(firstPerson("is calm and fishes daily")).toBe("I'm calm and fish daily"); expect(firstPerson("fishes the bay, surfs the point")).toBe("fish the bay, surf the point");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells surfboards and fishes")).toBe("sells surfboards and fishes"); expect(firstPerson("keeps tropical fishes")).toBe("keeps tropical fishes");
  });
});
