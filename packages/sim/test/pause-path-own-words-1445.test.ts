import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("hasPausePath", () => {
  test("a pause path in the member's own words counts", () => {
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true);
    expect(hasPausePath("You can opt me out any time.")).toBe(true);
    expect(hasPausePath("No more texts if you would rather not hear from us.")).toBe(true);
    expect(hasPausePath("Turn off notifications whenever you like.")).toBe(true);
    expect(hasPausePath("Just tell us to stop texting me and we will.")).toBe(true);
    expect(hasPausePath("Say don't text me and that is the end of it.")).toBe(true);
  });
  test("a plain no is still not a pause path", () => {
    expect(hasPausePath("No is fine, no pressure at all.")).toBe(false);
    expect(hasPausePath("Want to stop by later this week?")).toBe(false);
    expect(hasPausePath("No more questions after this one.")).toBe(false);
  });
});
