import { expect, test } from "vitest";
import { lovePrefs } from "../src/appProfile.ts";

const prefs = (tags: string[]) => lovePrefs([{ id: "f1", kind: "fact", value: "x", tags, scope: "agent_private" }] as never);

test("love prefs keep an age range and max miles only when they are real", () => {
  expect(prefs(["romance:age:25-35", "love:max_miles:10"])).toMatchObject({ ageRange: [25, 35], maxMiles: 10 });
  for (const bad of ["romance:age:-", "romance:age:18-", "romance:age:-30", "romance:age:35-25"]) {
    expect(prefs([bad]).ageRange).toBeUndefined();
  }
  for (const bad of ["love:max_miles:", "love:max_miles:-5", "love:max_miles:0"]) {
    expect(prefs([bad]).maxMiles).toBeUndefined();
  }
});
