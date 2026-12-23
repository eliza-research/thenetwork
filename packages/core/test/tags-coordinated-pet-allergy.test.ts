import { describe, expect, test } from "vitest";
import { evaluateTagHardFilters, extractTagsDeterministic } from "../src/tags/index.ts";

const context = { lane: "Friend", isMinor: false } as const;

describe("coordinated pet allergy extraction", () => {
  test.each([
    "I am allergic to cats and dogs",
    "I am allergic to dogs and cats",
    "I am allergic to both cats and dogs",
    "I am allergic to cats or dogs",
  ])("both species become hard allergy tags: %s", (statement) => {
    const member = extractTagsDeterministic(statement, context).tags;
    const ids = member.map((tag) => tag.tagId);
    expect(ids).toContain("pet:cat_allergy");
    expect(ids).toContain("pet:dog_allergy");
    expect(ids).not.toContain("interest:dogs");
    expect(ids).not.toContain("interest:cats");
    for (const tag of member.filter((tag) => tag.tagId.endsWith("_allergy"))) {
      expect(tag.polarity).toBe("avoids");
      expect(tag.filterMode).toBe("hard");
    }
    const catOwner = extractTagsDeterministic("I have a cat", context).tags;
    const dogOwner = extractTagsDeterministic("I have a dog", context).tags;
    expect(evaluateTagHardFilters(member, catOwner, "Friend")).toBe("tag_hard_conflict");
    expect(evaluateTagHardFilters(member, dogOwner, "Friend")).toBe("tag_hard_conflict");
  });

  test("negated coordinated allergy emits no allergy tag", () => {
    const member = extractTagsDeterministic("I am not allergic to cats and dogs", context).tags;
    expect(member.map((tag) => tag.tagId)).not.toContain("pet:cat_allergy");
    expect(member.map((tag) => tag.tagId)).not.toContain("pet:dog_allergy");
  });

  test("single allergy stays single", () => {
    const member = extractTagsDeterministic("I am allergic to cats", context).tags;
    expect(member.map((tag) => tag.tagId)).toContain("pet:cat_allergy");
    expect(member.map((tag) => tag.tagId)).not.toContain("pet:dog_allergy");
  });
});
