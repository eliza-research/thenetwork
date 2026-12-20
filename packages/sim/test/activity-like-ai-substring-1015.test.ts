import { describe, expect, test } from "vitest";
import type { Persona } from "../src/persona.ts";
import { activityLike, resolveActivity } from "../src/plans.ts";

const aiFan = { hidden: { interests: ["ai"], skills: [], desires: [] } } as unknown as Persona;

describe("activity naming by whole words", () => {
  test("an interest inside another word does not name it", () => {
    expect(activityLike(aiFan, "trail cleanup")).toBe(0.1);
    expect(activityLike(aiFan, "an AI meetup")).toBe(1);
  });

  test("a label inside another word does not resolve to that activity", () => {
    expect(resolveActivity("a playground picnic")?.id).not.toBe("theater_night");
    expect(resolveActivity("a play")?.id).toBe("theater_night");
  });
});
