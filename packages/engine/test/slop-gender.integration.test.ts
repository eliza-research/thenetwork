import { expect, test } from "vitest";
import { extractSlopProfile } from "../src/packs/slop/extract.ts";

test("reads stated gender from plain self wording", () => {
  const cases: [string, string | undefined][] = [
    ["I'm openly a woman", "woman"],
    ["I'm proudly a woman", "woman"],
    ["I'm openly a man", "man"],
    ["my gender is female", "woman"],
    ["my gender is male", "man"],
    ["I'm a woman", "woman"],
    ["I'm nonbinary", "nonbinary"],
    ["I'm proudly a girl dad", undefined],
    ["I'm openly a boy mom", undefined],
    ["I'm openly a girl mum", undefined],
    ["I'm proudly a boy father", undefined],
    ["I'm proudly a woman mother", undefined],
    ["I'm proudly a girl-dad", undefined],
    ["I'm proudly a boy-mom", undefined],
    ["I'm proudly a girl daddy", undefined],
    ["I'm proudly a boy mama", undefined],
    ["I'm proudly a girl parent", undefined],
    ["my gender is a girl dad", undefined],
    ["I'm proudly a girl mommy", undefined],
    ["I'm proudly a boy momma", undefined],
    ["I'm proudly a girl papa", undefined],
    ["I'm proudly a boy mummy", undefined],
    ["I'm proudly a girl dada", undefined],
    ["I'm proudly a girl pops", undefined],
    ["I'm proudly a boy and girl mom", undefined],
    ["I'm proudly a girl and boy dad", undefined],
    ["I'm proudly a boy, mom of two", undefined],
    ["I'm proudly a girl, dad of three", undefined],
    ["I'm proudly a boy and girl mama", undefined],
    ["I'm proudly a boy and girl ma", undefined],
    ["I'm proudly a boy and girl mamma", undefined],
    ["I'm proudly a boy and girl stepmom", undefined],
    ["I'm proudly a boy, mama of two", undefined],
    ["I'm proudly a boy and girl parent", undefined],
    ["I'm proudly a girl and boy parent", undefined],
    ["I'm proudly a girl, parent of three", undefined],
    ["I'm proudly a girl and boy pa", undefined],
    ["I'm proudly a girl and boy pop", undefined],
    ["I'm proudly a girl and boy stepdad", undefined],
    ["I'm proudly a man and a dad", "man"],
    ["I'm proudly a woman and a mom", "woman"],
    ["I'm proudly a dad of two", "man"],
    ["I'm proudly a woman, mother of two", "woman"],
    ["I'm proudly a dad", "man"],
    ["I'm proudly a mom", "woman"],
    ["my friend is a woman", undefined],
    ["looking for a woman", undefined],
    ["I'm not a woman", undefined],
    ["are you a woman?", undefined],
  ];
  for (const [text, want] of cases) {
    expect(extractSlopProfile([text]).gender?.value, text).toBe(want);
  }
});

test("does not read gender from non-statement frames", () => {
  const frames = [
    "if my gender is female then show me men",
    "just kidding, my gender is female",
    "imagine I'm openly a woman",
    "\"my gender is female\"",
    "she said my gender is female",
    "suppose my gender is male",
    "my gender is female, just kidding",
    "my gender is female. Just kidding",
    "I'm openly a woman! Just kidding",
    "what if I'm openly a man?",
    "my gender is female?",
    "I won't say my gender is female",
    "I'm openly a woman \"for real\"",
    "I'm openly a woman, said it plainly",
    "for the record, my gender is female",
  ];
  for (const text of frames) {
    expect(extractSlopProfile([text]).gender?.value, text).toBeUndefined();
  }
});
