import { DAY, EngineRng } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { warmPathValue } from "../src/genkit.ts";
import { warmPath } from "../src/packs/network/generators.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("warmPathValue", () => {
  test("a NaN tie strength reads as no warm path, not NaN", () => {
    expect(warmPathValue(Number.NaN)).toBe(0.3);
  });

  test("real strengths keep the inverted U", () => {
    expect(warmPathValue(0)).toBe(0.3);
    expect(warmPathValue(0.5)).toBe(1);
    expect(warmPathValue(1)).toBe(0.3);
    expect(warmPathValue(Number.POSITIVE_INFINITY)).toBe(0.3);
    expect(warmPathValue(Number.NEGATIVE_INFINITY)).toBe(0.3);
  });
});

// Regression: a NaN route considered first (a-bad sorts before b-good) must not hide
// the valid 0.5 x 1 route through b-good during intermediary selection in warmTie.
function route(badStrength?: number) {
  const input = emptyInput();
  for (const id of ["asker", "partner", "a-bad", "b-good"]) {
    input.members.push(baseMember(id));
  }
  input.intents.push({
    id: "intent-asker", memberId: "asker", objective: "Find a mentor",
    category: "professional", horizonDays: 14, status: "active", createdAt: input.now - DAY,
  }, {
    id: "intent-partner", memberId: "partner", objective: "Mentor someone earlier in their career",
    category: "professional", horizonDays: 14, status: "active", createdAt: input.now - DAY,
  });
  for (const id of ["asker", "partner"]) {
    const skills = ["fundraising", "design", "software"];
    input.facets.push(
      facet(id, 0, "offer", "Work experience I can share", skills),
      facet(id, 1, "desire", "Work experience I seek", skills, "matchable"),
      facet(id, 2, "interest", "Software and startups", ["software", "startups"]),
    );
  }
  const addEdge = (from: string, to: string, strength: number) =>
    input.edges.push({ from, to, type: "knows", strength, explicit: true, createdAt: input.now - DAY });
  addEdge("asker", "b-good", 0.5);
  addEdge("b-good", "partner", 1);
  if (badStrength !== undefined) {
    addEdge("asker", "a-bad", badStrength);
    addEdge("a-bad", "partner", 1);
  }

  const w = new World(input, resolveConfig({ maxPerIntent: 1 }), localEmbed);
  const found = warmPath({ w, rng: new EngineRng(1), memberExclusions: {} })
    .find(c => c.participants.includes("asker") && c.participants.includes("partner"));
  return found && { via: found.via, warm: found.warm };
}

describe("warmPath intermediary selection", () => {
  test("two finite edges produce the strongest warm-path score", () => {
    expect(route()).toEqual({ via: "b-good", warm: 1 });
  });

  test("a NaN route does not hide a valid route", () => {
    expect(route(Number.NaN)).toEqual({ via: "b-good", warm: 1 });
  });
});
