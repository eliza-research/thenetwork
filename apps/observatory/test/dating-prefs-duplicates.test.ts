import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { datingPrefs } from "../src/appProfile.ts";

const facet = (id: string, tags: string[]) => ({ id, kind: "preference", value: "", tags, scope: "shareable" }) as Facet;

describe("datingPrefs lists", () => {
  test("a preference recorded twice is listed once", () => {
    const prefs = datingPrefs([
      facet("a", ["romance:seeks:women", "slop:activity:hiking", "slop:dealbreaker:smoking"]),
      facet("b", ["romance:seeks:women", "romance:seeks:men", "slop:activity:hiking", "slop:dealbreaker:smoking"]),
    ]);
    expect(prefs.seeks).toEqual(["women", "men"]);
    expect(prefs.activities).toEqual(["hiking"]);
    expect(prefs.dealbreakers).toEqual(["smoking"]);
  });

  test("distinct preferences keep their order", () => {
    const prefs = datingPrefs([facet("a", ["romance:seeks:men", "romance:seeks:women"])]);
    expect(prefs.seeks).toEqual(["men", "women"]);
  });
});
