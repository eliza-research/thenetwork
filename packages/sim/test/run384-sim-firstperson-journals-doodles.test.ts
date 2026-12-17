import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-journals-doodles", () => {
  test("sim-firstperson-journals-doodles", () => {
    expect(firstPerson("journals on weekends")).toBe("journal on weekends"); expect(firstPerson("is calm and doodles daily")).toBe("I'm calm and doodle daily"); expect(firstPerson("doodles the margin, journals the day")).toBe("doodle the margin, journal the day");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells pens and doodles")).toBe("sells pens and doodles"); expect(firstPerson("keeps two journals")).toBe("keeps two journals");
    expect(firstPerson("is fond of journals and doodles")).toBe("I'm fond of journals and doodles");
  });
});
