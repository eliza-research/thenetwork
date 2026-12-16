import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-sketches-sculpts-brews", () => {
  test("sim-firstperson-sketches-sculpts-brews", () => {
    expect(firstPerson("sketches on weekends")).toBe("sketch on weekends"); expect(firstPerson("is calm and sculpts daily")).toBe("I'm calm and sculpt daily"); expect(firstPerson("brews kombucha, sketches murals")).toBe("brew kombucha, sketch murals");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells sketches at markets")).toBe("sells sketches at markets"); expect(firstPerson("sells brushes and sketches")).toBe("sells brushes and sketches");
  });
});
