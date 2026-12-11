// spec/cofounderIntent.md, "Story: Meet a cofounder as an equal"
// The shell lists a wanted value as a seek: a both-roles member wants any
// stated role, so it seeks the two roles it spans.
import { describe, expect, test } from "vitest";
import {
  unstatedCofounderFacts,
  type CofounderFacts,
} from "../../core/src/generated/cofounderIntent.ts";
import { cofounderFactTags } from "../src/packs/network/cofounderFacts.ts";

const facts = (role: CofounderFacts["role"], roleImportance: CofounderFacts["roleImportance"]): CofounderFacts => ({
  ...unstatedCofounderFacts,
  role,
  roleImportance,
});

describe("cofounderFactTags both-roles seeks", () => {
  test("a both-roles member with a rated role seeks technical and business", () => {
    expect(cofounderFactTags(facts("BothRoles", "MustHave")).seeks).toEqual([
      "cofounder_role:technical",
      "cofounder_role:business",
    ]);
    expect(cofounderFactTags(facts("BothRoles", "Preference")).seeks).toEqual([
      "cofounder_role:technical",
      "cofounder_role:business",
    ]);
  });

  test("a both-roles member that does not mind the role seeks no role", () => {
    expect(cofounderFactTags(facts("BothRoles", "DoNotMind")).seeks).toEqual([]);
  });
});
