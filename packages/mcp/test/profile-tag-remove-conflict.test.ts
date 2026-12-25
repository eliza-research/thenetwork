import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

const host = defaultApps().friends;
const about = "Weekends work best for me.";

describe("submit_profile tag add/remove conflict", () => {
  test("the same tag in tags and remove_tags is refused in any case", () => {
    expect(checkArgs("submit_profile", { about, tags: ["climbing"], remove_tags: ["Climbing"] }, [], host).ok).toBe(false);
    expect(checkArgs("submit_profile", { about, tags: ["rowing", "climbing"], remove_tags: ["climbing"] }, [], host).ok).toBe(false);
  });
  test("disjoint add and remove lists still pass", () => {
    const r = checkArgs("submit_profile", { about, tags: ["climbing"], remove_tags: ["rowing"] }, [], host);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.profileExtras).toEqual({ tags: ["climbing"], removeTags: ["rowing"] });
    expect(checkArgs("submit_profile", { about, tags: ["climbing"] }, [], host).ok).toBe(true);
    expect(checkArgs("submit_profile", { about, remove_tags: ["climbing"] }, [], host).ok).toBe(true);
  });
});
