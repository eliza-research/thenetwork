import { describe, expect, test } from "vitest";
import { lovePrefs } from "../src/appProfile.ts";

const facet = (tags: string[]) =>
  ({ id: "f1", kind: "fact", value: "prefs", scope: "matchable", tags }) as never;

describe("lovePrefs list-valued tags", () => {
  test("blank and repeated entries are stated once, trimmed, in order", () => {
    const prefs = lovePrefs([facet([
      "romance:seeks:women", "romance:seeks: women ", "romance:seeks:", "romance:seeks:men",
      "love:dealbreaker:smoking", "love:dealbreaker:smoking",
      "love:activity:hiking", "love:activity: hiking",
    ])]);
    expect(prefs.seeks).toEqual(["women", "men"]);
    expect(prefs.dealbreakers).toEqual(["smoking"]);
    expect(prefs.activities).toEqual(["hiking"]);
  });

  test("distinct entries are all kept", () => {
    const prefs = lovePrefs([facet(["romance:seeks:women", "romance:seeks:men"])]);
    expect(prefs.seeks).toEqual(["women", "men"]);
  });
});
