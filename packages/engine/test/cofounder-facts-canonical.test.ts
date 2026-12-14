import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { businessCofounderFactsOf } from "../src/packs/business/cofounder.ts";

function facts(tags: string[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  return businessCofounderFactsOf(new World(input, resolveConfig({ seed: 1 }), localEmbed), "m1");
}

describe("cofounder fact tag canonicalization", () => {
  test("lower-case tags still parse", () => {
    const f = facts(["cofounder:role:technical", "cofounder:commitment:full_time", "cofounder:must:role", "cofounder:remote:yes"]);
    expect(f.role).toBe("TechnicalCofounder");
    expect(f.commitment).toBe("FullTimeNow");
    expect(f.roleImportance).toBe("MustHave");
    expect(f.remoteOk).toBe(true);
  });
  test("capitalized and padded values are read like the extras reader reads them", () => {
    const f = facts(["cofounder:role:Technical", "cofounder:commitment: Full_Time ", "cofounder:idea:Has_Idea", "cofounder:stage:Prototype", "cofounder:risk:Either", "cofounder:must:Role", "cofounder:remote:Yes"]);
    expect(f.role).toBe("TechnicalCofounder");
    expect(f.commitment).toBe("FullTimeNow");
    expect(f.idea).toBe("HasIdea");
    expect(f.stage).toBe("PrototypeStage");
    expect(f.risk).toBe("EitherRisk");
    expect(f.roleImportance).toBe("MustHave");
    expect(f.remoteOk).toBe(true);
  });
});
