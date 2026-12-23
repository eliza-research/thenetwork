import { describe, expect, test } from "vitest";
import { scrubTagFromAbout } from "../service/profile-about-scrub.ts";

const withoutCoffee = (about: string) => scrubTagFromAbout(about, "interest:coffee");

// Removing a tag edits the member's saved note, so everything that is not about the tag must survive as written.
describe("scrubTagFromAbout keeps dots inside words", () => {
  test.each([
    ["I build maya.dev. I love coffee.", "I build maya.dev."],
    ["I run 3.5 miles a day. Into coffee and jazz.", "I run 3.5 miles a day. Into jazz."],
    ["I like coffee, jazz, and 5.30 am swims.", "I like jazz and 5.30 am swims."],
    ["Ph.D. student who likes coffee and jazz", "Ph.D. student who likes jazz"],
    ["I moved to the U.S. in 2019. I love coffee.", "I moved to the U.S. in 2019."],
    ["Into coffee and jazz, I write .NET code.", "Into jazz, I write .NET code."],
  ])("%s", (about, expected) => {
    expect(withoutCoffee(about)).toBe(expected);
  });

  test.each([
    "I can't drink coffee. I run 3.5 miles.",
    "I write .NET code and never drink coffee.",
    "I work at a coffee roaster. Portfolio: maya.dev/work?id=2",
  ])("leaves a note with nothing to remove as it is: %s", about => {
    expect(withoutCoffee(about)).toBe(about);
  });

  test("still splits real sentences on every end mark", () => {
    expect(withoutCoffee("I love coffee! Into hiking?! Coffee and jazz... Dog dad.")).toBe("Into hiking?! Jazz... Dog dad.");
  });
});
