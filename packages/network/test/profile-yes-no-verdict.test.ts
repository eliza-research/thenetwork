import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

// A bare yes/no verdict after a named thing refuses or accepts that thing
// ("hiking no, cooking yes"), and a bare "yes <thing>" after a refusal
// restarts the clause ("no hiking, yes cooking"). Neither form may store
// the refused thing or drop the accepted one.
describe("extractProfile bare yes/no verdicts", () => {
  test("a postposed no refuses the named interest", () => {
    const p = extractProfile("hiking no, cooking yes", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("an is-a-no verdict refuses the named interest", () => {
    const p = extractProfile("hiking is a no, cooking is a yes", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a yes restart after a refusal keeps the accepted interest", () => {
    const p = extractProfile("no hiking, yes cooking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a postposed no refuses the named want", () => {
    const p = extractProfile("dating no, friends yes", "nyc");
    expect(p.desireIds).not.toContain("dating");
    expect(p.notWanted).toContain("dating");
  });

  test("a plain negated list with no yes verdict stays negated", () => {
    const p = extractProfile("no hiking, camping", "nyc");
    expect(p.interests).not.toContain("hiking");
    expect(p.interests).not.toContain("camping");
  });

  test("a no-problem idiom after a name is not a refusal", () => {
    const p = extractProfile("hiking no problem, cooking", "nyc");
    expect(p.interests).toContain("hiking");
    expect(p.interests).toContain("cooking");
  });

  test("plain named interests are unchanged", () => {
    const p = extractProfile("hiking, cooking", "nyc");
    expect(p.interests).toContain("hiking");
    expect(p.interests).toContain("cooking");
  });
});
