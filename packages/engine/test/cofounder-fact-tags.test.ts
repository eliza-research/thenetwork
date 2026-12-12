// spec/cofounderIntent.md, "Story: Meet a cofounder as an equal"
// The shell lists every wanted role as a seek: a both-roles member wants any
// stated role, so it seeks all four cofounder roles.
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

describe("cofounderFactTags role seeks", () => {
  test("a both-roles member with a rated role seeks all four cofounder roles", () => {
    const allRoles = [
      "cofounder_role:technical",
      "cofounder_role:business",
      "cofounder_role:product_design",
      "cofounder_role:gtm_ops",
    ];
    expect(cofounderFactTags(facts("BothRoles", "MustHave")).seeks).toEqual(allRoles);
    expect(cofounderFactTags(facts("BothRoles", "Preference")).seeks).toEqual(allRoles);
  });

  test("each single role seeks its complementary roles when rated", () => {
    expect(cofounderFactTags(facts("TechnicalCofounder", "MustHave")).seeks).toEqual([
      "cofounder_role:business",
      "cofounder_role:product_design",
      "cofounder_role:gtm_ops",
    ]);
    expect(cofounderFactTags(facts("BusinessCofounder", "MustHave")).seeks).toEqual([
      "cofounder_role:technical",
      "cofounder_role:product_design",
    ]);
    expect(cofounderFactTags(facts("ProductDesignCofounder", "MustHave")).seeks).toEqual([
      "cofounder_role:technical",
      "cofounder_role:gtm_ops",
      "cofounder_role:business",
    ]);
  });

  test("a both-roles member that does not mind the role seeks no role", () => {
    expect(cofounderFactTags(facts("BothRoles", "DoNotMind")).seeks).toEqual([]);
  });
});
