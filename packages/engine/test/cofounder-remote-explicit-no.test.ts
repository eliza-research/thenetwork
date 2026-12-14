import { describe, expect, test } from "vitest";
import type { StructuredTagRecord } from "@thenetwork/core";
import { cofounderFactsOf } from "../src/packs/network/cofounderFacts.ts";
import type { World } from "../src/world.ts";

const worldOf = (tags: string[], entityTags: Partial<StructuredTagRecord>[] = []): World => ({
  get: () => ({
    match: [{ kind: "preference", scope: "matchable", provenance: "said", confirmedByMember: true, app: "ntwrk", tags }],
    m: { homeCity: "nyc" },
  }),
  input: { entityTags: { a: entityTags } },
}) as unknown as World;

const remoteOk = (tags: string[], entityTags: Partial<StructuredTagRecord>[] = []) =>
  cofounderFactsOf(worldOf(tags, entityTags), "a", "ntwrk").remoteOk;

describe("cofounder remote refusal", () => {
  test("an explicit cofounder:remote:no beats a generic work_mode:remote facet tag", () => {
    expect(remoteOk(["cofounder:remote:no", "work_mode:remote"])).toBe(false);
    expect(remoteOk(["cofounder:remote:no", "cofounder:remote:yes"])).toBe(false);
  });

  test("an explicit cofounder:remote:no beats a structured remote tag", () => {
    expect(remoteOk(["cofounder:remote:no"], [{ tagId: "work_mode:remote", polarity: "has", privacyScope: "matchable" }])).toBe(false);
  });

  test("in-person-only and avoided remote tags refuse remote matching", () => {
    expect(remoteOk(["work_mode:in_person_only", "work_mode:remote"])).toBe(false);
    expect(remoteOk(["work_mode:remote"], [{ tagId: "work_mode:in_person_only", polarity: "has", privacyScope: "matchable" }])).toBe(false);
    expect(remoteOk([], [
      { tagId: "work_mode:remote", polarity: "has", privacyScope: "matchable" },
      { tagId: "work_mode:remote_only", polarity: "avoids", privacyScope: "matchable" },
    ])).toBe(false);
  });

  test("an agent_private structured remote tag is not a matching signal", () => {
    expect(remoteOk([], [{ tagId: "work_mode:remote", polarity: "has", privacyScope: "agent_private" }])).toBe(false);
  });

  test("unrefused remote signals still count", () => {
    expect(remoteOk(["cofounder:remote:yes"])).toBe(true);
    expect(remoteOk(["work_mode:remote"])).toBe(true);
    expect(remoteOk([], [{ tagId: "work_mode:remote", polarity: "has", privacyScope: "matchable" }])).toBe(true);
    expect(remoteOk(["cofounder:remote:no"])).toBe(false);
  });
});
