import { DAY } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { buildPassContext } from "../src/packs/network/judgeContext.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

describe("compact judge context", () => {
  test("member ids in facet values, the anchor request, and the objective scrub to refs", () => {
    const input = emptyInput(NOW);
    input.members.push(
      baseMember("sf-1-1001", { homeCity: "sf" }),
      baseMember("sf-1-1002", { homeCity: "sf" }),
    );
    input.facets.push(
      facet("sf-1-1001", 0, "interest", "Climbs with sf-1-1002 and nyc-2-2003 on weekends", ["climbing"]),
      { ...facet("sf-1-1001", 1, "trait", "Met sf-1-1002 at the gym", ["gym"]), scope: "matchable" as const },
      facet("sf-1-1002", 0, "interest", "Bouldering", ["climbing"]),
    );
    input.intents.push({
      id: "i-1",
      memberId: "sf-1-1001",
      status: "active",
      category: "hobby",
      objective: "Find a climbing partner like sf-1-1002",
      createdAt: NOW - DAY,
      horizonDays: 14,
    });

    const w = new World(input, resolveConfig({}), localEmbed);
    const cand: Candidate = {
      key: "k",
      kind: "intro",
      generator: "intent_to_capability",
      category: "hobby",
      participants: ["sf-1-1001", "sf-1-1002"],
      roles: { "sf-1-1001": "peer", "sf-1-1002": "peer" },
      format: "one_to_one",
      objective: "Introduce sf-1-1001 to sf-1-1002",
      city: "sf",
      channels: new Set(),
      evidence: {},
      fit: 1,
      benefit: {},
      warm: 0,
      alternates: [],
      exploration: false,
      safetyClass: "low",
      timeSensitive: false,
      riskText: "climbing",
      lane: "Friend",
      anchor: { type: "intent", id: "i-1" },
    };

    const { context, refs } = buildPassContext(w, cand, "compact");
    expect(refs).toEqual({ P1: "sf-1-1001", P2: "sf-1-1002" });
    const text = JSON.stringify(context);
    expect(text).not.toContain("sf-1-1001");
    expect(text).not.toContain("sf-1-1002");
    expect(text).not.toContain("nyc-2-2003");
    expect(text).toContain("Climbs with P2 and another member on weekends");
    expect(text).toContain("Find a climbing partner like P2");
    expect(text).toContain("Introduce P1 to P2");
  });
});
