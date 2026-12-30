import { expect, test } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";

const goal = (messages: string[]) => extractLoveProfile(messages).goal?.value;

test("the last goal statement in a message wins", () => {
  // A correction later in the same message overrides the goal just stated.
  expect(goal(["looking for something serious, actually just casual"])).toBe("casual");
  expect(goal(["looking for something casual, actually something serious"])).toBe("long_term");
  expect(goal(["something serious but open to casual"])).toBe("casual");
  expect(goal(["casual but open to something serious"])).toBe("long_term");
  // An unsure phrase before an explicit goal does not override it, and one
  // scoped to another topic after it does not either.
  expect(goal(["not sure yet, actually looking for something serious"])).toBe("long_term");
  expect(goal(["not sure yet, actually just casual"])).toBe("casual");
  expect(goal(["looking for something serious, not sure about kids yet"])).toBe("long_term");
  // Single statements and cross-message correction keep working as before.
  expect(goal(["looking for something serious"])).toBe("long_term");
  expect(goal(["just casual"])).toBe("casual");
  expect(goal(["looking for something serious", "actually just casual"])).toBe("casual");
  expect(goal(["just casual", "actually looking for something serious"])).toBe("long_term");
});
