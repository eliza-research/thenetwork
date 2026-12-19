import { describe, expect, it } from "vitest";

import { DAY } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import { attendedGroup } from "../src/packs/friendship/rules.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { InteractionRecord } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

function worldWith(interactions: InteractionRecord[]): World {
  const input = emptyInput(NOW);
  for (const id of ["a", "b", "c", "d", "x", "y"]) {
    input.members.push(baseMember(id, { homeCity: "nyc" }));
  }
  input.interactions = interactions;
  return new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
}

const record = (
  id: string,
  participants: string[],
  outcome: InteractionRecord["outcome"],
  extra: Partial<InteractionRecord> = {},
): InteractionRecord => ({
  id,
  kind: "group",
  category: "social",
  participants,
  at: NOW - DAY,
  outcome,
  ...extra,
});

// Each attendee's feedback writes one completed record naming every booked
// seat, and a member who said they did not come writes a sibling no_show
// record for the same opportunity. group_first must credit attendance, not
// a booked seat: "one-to-one only after attending a group".
describe("attendedGroup group_first credit", () => {
  it("credits every member of a clean completed group", () => {
    const w = worldWith([record("o1:fb:a", ["a", "b", "c"], "completed")]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "b")).toBe(true);
    expect(attendedGroup(w, "c")).toBe(true);
  });

  it("does not credit a member who said they did not come", () => {
    const w = worldWith([
      record("o1:fb:a", ["a", "b", "c"], "completed"),
      record("o1:fb:c", ["a", "b", "c"], "no_show", { noShowBy: ["c"] }),
    ]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "b")).toBe(true);
    expect(attendedGroup(w, "c")).toBe(false);
  });

  it("does not credit a legacy no-show record that carries no noShowBy mark", () => {
    const w = worldWith([
      record("o1:fb:a", ["a", "b", "c"], "completed"),
      record("o1:fb:c", ["a", "b", "c"], "no_show"),
    ]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "b")).toBe(true);
    expect(attendedGroup(w, "c")).toBe(false);
  });

  it("does not credit a no-show in a group of four, and keeps the attendees", () => {
    const w = worldWith([
      record("o1:fb:a", ["a", "b", "c", "d"], "completed"),
      record("o1:fb:b", ["a", "b", "c", "d"], "completed"),
      record("o1:fb:d", ["a", "b", "c", "d"], "no_show", { noShowBy: ["d"] }),
    ]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "c")).toBe(true);
    expect(attendedGroup(w, "d")).toBe(false);
  });

  it("does not credit members named absent on the completed record itself", () => {
    const w = worldWith([
      record("o1", ["a", "b", "c", "d"], "completed", { noShowBy: ["d"] }),
      record("o2", ["a", "x", "y"], "completed", { declinedBy: ["x"] }),
    ]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "d")).toBe(false);
    expect(attendedGroup(w, "x")).toBe(false);
  });

  it("keys sibling records by opportunityId when present", () => {
    const w = worldWith([
      record("r1", ["a", "b", "c", "d"], "completed", { opportunityId: "o9" }),
      record("r2", ["a", "b", "c", "d"], "no_show", { opportunityId: "o9", noShowBy: ["d"] }),
    ]);
    expect(attendedGroup(w, "a")).toBe(true);
    expect(attendedGroup(w, "d")).toBe(false);
  });

  it("does not strip credit for an absence in a different opportunity", () => {
    const w = worldWith([
      record("o1:fb:a", ["a", "b", "c"], "completed"),
      record("o2:fb:c", ["c", "x", "y"], "no_show", { noShowBy: ["c"] }),
    ]);
    expect(attendedGroup(w, "c")).toBe(true);
  });

  it("does not credit a future completed group or a completed pair", () => {
    const w = worldWith([
      record("o1:fb:a", ["a", "b", "c"], "completed", { at: NOW + DAY }),
      record("o2:fb:x", ["x", "y"], "completed", { kind: "intro" }),
    ]);
    expect(attendedGroup(w, "a")).toBe(false);
    expect(attendedGroup(w, "x")).toBe(false);
  });
});
