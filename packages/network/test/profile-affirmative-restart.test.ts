import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

// An affirmative like-verb restarts the clause: the negation before it
// scopes over the refused thing only, not over what the member then says
// they love.
describe("extractProfile affirmative restart after a negation", () => {
  test("hate X and love Y keeps Y", () => {
    const p = extractProfile("I hate hiking and love cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("avoid X and enjoy Y keeps Y", () => {
    const p = extractProfile("I avoid hiking and enjoy cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a comma restart with a like-verb keeps Y", () => {
    const p = extractProfile("never hiking, love cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a plain negated list with no restart stays negated", () => {
    const p = extractProfile("I hate hiking and cooking", "nyc");
    expect(p.interests).not.toContain("hiking");
    expect(p.interests).not.toContain("cooking");
  });

  test("two affirmative clauses keep both", () => {
    const p = extractProfile("I love hiking and love cooking", "nyc");
    expect(p.interests).toContain("hiking");
    expect(p.interests).toContain("cooking");
  });
});
