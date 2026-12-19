// spec/cofounderIntent.md, "Story: Meet a cofounder as an equal": the shell
// lists a wanted value as a seek. An either member wants any stated idea and
// any stated risk profile; a bootstrapped member wants bootstrapped or
// either, and a venture-scale member wants venture scale or either.
import { describe, expect, test } from "vitest";
import {
  unstatedCofounderFacts,
  type CofounderFacts,
} from "../../core/src/generated/cofounderIntent.ts";
import { cofounderFactTags } from "../src/packs/network/cofounderFacts.ts";

const facts = (over: Partial<CofounderFacts>): CofounderFacts => ({
  ...unstatedCofounderFacts,
  ...over,
});

describe("cofounderFactTags either seeks", () => {
  test("an either-idea member with a rated idea seeks both stated idea values", () => {
    expect(cofounderFactTags(facts({ idea: "IdeaEither", ideaImportance: "MustHave" })).seeks).toEqual([
      "cofounder_idea:has_idea",
      "cofounder_idea:open",
    ]);
    expect(cofounderFactTags(facts({ idea: "IdeaEither", ideaImportance: "Preference" })).seeks).toEqual([
      "cofounder_idea:has_idea",
      "cofounder_idea:open",
    ]);
    expect(cofounderFactTags(facts({ idea: "IdeaEither", ideaImportance: "DoNotMind" })).seeks).toEqual([]);
  });

  test("a rated risk profile seeks every wanted risk value, including either", () => {
    expect(cofounderFactTags(facts({ risk: "BootstrappedRisk", riskImportance: "Preference" })).seeks).toEqual([
      "cofounder_risk:bootstrapped",
      "cofounder_risk:either",
    ]);
    expect(cofounderFactTags(facts({ risk: "VentureScaleRisk", riskImportance: "Preference" })).seeks).toEqual([
      "cofounder_risk:venture",
      "cofounder_risk:either",
    ]);
    expect(cofounderFactTags(facts({ risk: "EitherRisk", riskImportance: "MustHave" })).seeks).toEqual([
      "cofounder_risk:bootstrapped",
      "cofounder_risk:venture",
      "cofounder_risk:either",
    ]);
    expect(cofounderFactTags(facts({ risk: "EitherRisk", riskImportance: "DoNotMind" })).seeks).toEqual([]);
  });
});
