import { describe, expect, test } from "vitest";
import { resolveActivity } from "../src/plans.ts";

describe("resolveActivity word boundaries", () => {
  test("a label inside a longer word does not resolve", () => {
    expect(resolveActivity("a playground meetup")).toBeUndefined();
    expect(resolveActivity("tennisx social")).toBeUndefined();
    expect(resolveActivity("bowlingx night")).toBeUndefined();
  });

  test("named activities keep resolving", () => {
    expect(resolveActivity("a play")?.id).toBe("theater_night");
    expect(resolveActivity("tennis on Saturday")?.id).toBe("tennis");
    expect(resolveActivity("group run")?.id).toBe("group_run");
    expect(resolveActivity("an easy group run please")?.id).toBe("group_run");
  });
});
