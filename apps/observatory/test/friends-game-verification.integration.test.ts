import { expect, test } from "vitest";
import { canBeMatched, DAY } from "@thenetwork/core";
import { rowsFromGame } from "../db/writer.ts";
import { game, T } from "./consent-fixture.ts";

test("the Friends game reviews eligible adults and never contacts a pending member about a match", async () => {
  const source = await game({ app: "friends", seed: 1, city: "nyc" });
  expect((await source.control({ type: "step", ms: 5 * DAY })).ok).toBe(true);
  const { members, facets } = source.world.snapshot();
  const approved = new Set<string>(members.filter(m => canBeMatched(m.age) && m.ageCheckPassed === true &&
    facets.some(f => f.memberId === m.id && f.tags.includes("verify:age:pass") && f.tags.includes("verify:liveness:pass"))).map(m => m.id));
  expect(approved.size).toBe(20);
  expect(members.some(m => canBeMatched(m.age) && !approved.has(m.id))).toBe(true);
  expect(members.every(m => canBeMatched(m.age) || !m.ageCheckPassed)).toBe(true);
  const rows = rowsFromGame(source);
  const contacts = rows.messages.filter(m => m.direction === "outbound" && !m.system && !!m.opportunity_id);
  expect(rows.opportunities.length).toBeGreaterThan(0);
  expect(contacts.length).toBeGreaterThan(0);
  expect(contacts.every(m => typeof m.member_id === "string" && approved.has(m.member_id))).toBe(true);
  expect(rows.participations.every(p => typeof p.member_id === "string" && approved.has(p.member_id))).toBe(true);
}, T);
