// Repro TN-R14-1: a newcomer whose only intro closed still gets a welcome coffee.
// Defect: localEncounters() in packages/network/src/network.ts skips a newcomer
// whenever ANY opportunity names them, including a stage "closed" one — and
// closed opps are never deleted. The 7-day welcome window then expires with
// no welcome ever sent.
// Expected: 1 newcomer_welcome opp for ["new", "preferred"].
// Buggy behaviour: 0 newcomer_welcome opps.
import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Mini, type Spec } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const person = (id: string, name: string, area: string): Spec => ({
  id,
  name,
  area,
  age: 30,
  interests: ["hiking"],
});

test("a newcomer whose only intro closed still gets a welcome", async () => {
  const w = new Mini(
    [
      person("preferred", "Anna Reed", "Williamsburg"),
      person("fallback", "Bea Lane", "Greenpoint"),
      person("inviter", "Cam Fox", "Williamsburg"),
    ],
    { inlineJudge: holdEveryItem.inline, plans: false },
  );
  await w.onboard("preferred", "fallback", "inviter");
  w.clock.advance(8 * DAY);
  w.add(person("new", "Dev Singh", "Williamsburg"));
  w.members.find((member) => member.id === "new")!.invitedBy = "inviter";
  await w.onboard("new");

  // Give the newcomer one intro, then close it at review (rejected, no meeting).
  const id = w.propose(["new", "preferred"]);
  const appeared = await w.runUntil(
    () => w.net.exportState().opps.some((row) => row.id === id),
    2 * DAY,
  );
  expect(appeared).toBe(true);
  const opp = w.net.exportState().opps.find((row) => row.id === id)!;
  expect(opp.stage).toBe("review");
  expect(w.net.review(id, "reject", { reviewer: "sim_staff" })).toBe(true);
  expect(w.net.exportState().opps.find((row) => row.id === id)?.stage).toBe("closed");

  // No welcome may have been created yet (the review-stage opp blocked it).
  expect(
    w.net.exportState().opps.filter((row) => row.origin === "newcomer_welcome"),
  ).toHaveLength(0);

  await w.run(2 * DAY);
  const welcomes = w.net.exportState().opps.filter((row) => row.origin === "newcomer_welcome");
  expect(welcomes).toHaveLength(1);
  // The review-rejected pair ("new", "preferred") is on the 60-day pair-history
  // cooldown (pairHistory, network.ts:4693), so the welcome correctly picks the
  // other compatible host instead of re-pairing the rejected one.
  expect(welcomes[0]).toMatchObject({ participants: ["new", "fallback"] });
});
