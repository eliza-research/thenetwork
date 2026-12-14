import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

// An elliptical affirmative "into <thing>" clause restarts the profile
// clause: the negation before it scopes over the refused thing only, not
// over the interest the member then names.
describe("extractProfile into restart after a negation", () => {
  test("not into X, into Y keeps Y", () => {
    const p = extractProfile("not into hiking, into cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a degree word before into still restarts", () => {
    const p = extractProfile("not into hiking, very into cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("and into Y keeps Y", () => {
    const p = extractProfile("not into hiking and into cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a plain negated list with no restart stays negated", () => {
    const p = extractProfile("not into hiking or cooking", "nyc");
    expect(p.interests).not.toContain("hiking");
    expect(p.interests).not.toContain("cooking");
    const q = extractProfile("i am not into hiking, camping", "nyc");
    expect(q.interests).not.toContain("camping");
  });

  test("an affirmative into clause before the negation is unchanged", () => {
    const p = extractProfile("into cooking, not into hiking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });
});
