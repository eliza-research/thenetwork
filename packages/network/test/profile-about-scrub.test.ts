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
    ["Into coffee and jazz, I write !important CSS.", "Into jazz, I write !important CSS."],
    ["Into coffee and jazz !", "Into jazz!"],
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

  test.each([
    ["I love coffee.\u201D Into hiking.", "Into hiking."],
    ['I love coffee." Into hiking.', "Into hiking."],
    ["(I love coffee.) Into hiking.", "Into hiking."],
    ["My motto: \u201CLive slow. I love coffee.\u201D Into hiking.", "My motto: \u201CLive slow.\u201D Into hiking."],
    ['My motto: "Live slow. I love coffee." Into hiking.', 'My motto: "Live slow." Into hiking.'],
    ["My motto: 'Live slow. I love coffee.' Into hiking.", "My motto: 'Live slow.' Into hiking."],
    ["My motto: \u2018Live slow. I love coffee.\u2019 Into hiking.", "My motto: \u2018Live slow.\u2019 Into hiking."],
    ["My motto: 'Don't rush. I love coffee.' Into hiking.", "My motto: 'Don't rush.' Into hiking."],
    ["My motto: \u2018Don\u2019t rush. I love coffee.\u2019 Into hiking.", "My motto: \u2018Don\u2019t rush.\u2019 Into hiking."],
    ["I don't rush. I love coffee.' Into hiking.", "I don't rush. Into hiking."],
    ["I'm a '90s kid. I love coffee.' Into hiking.", "I'm a '90s kid. Into hiking."],
    ["'Live slow.' I love coffee.' Into hiking.", "'Live slow.' Into hiking."],
    ["\u201CMotto: \u2018Live slow. I love coffee.\u2019\u201D Into hiking.", "\u201CMotto: \u2018Live slow.\u2019\u201D Into hiking."],
    ["\u201CLive slow. \u2018I love coffee.\u2019\u201D Into hiking.", "\u201CLive slow.\u201D Into hiking."],
    ["\u2018I love coffee.\u2019 Into hiking.", "Into hiking."],
    ["'I love coffee.' Into hiking.", "Into hiking."],
    ["(Live slow. I love coffee.) Into hiking.", "(Live slow.) Into hiking."],
    ["(Into coffee and jazz.) Dog dad.", "(Into jazz.) Dog dad."],
    ["\u201CInto coffee and jazz.\u201D Dog dad.", "\u201CInto jazz.\u201D Dog dad."],
  ])("ends a sentence at a closing quote or bracket: %s", (about, expected) => {
    expect(withoutCoffee(about)).toBe(expected);
  });

  test("still splits real sentences on every end mark", () => {
    expect(withoutCoffee("I love coffee! Into hiking?! Coffee and jazz... Dog dad.")).toBe("Into hiking?! Jazz... Dog dad.");
  });
});
