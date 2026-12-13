import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Mini, START, type Spec } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const person = (id: string, name: string, area: string): Spec => ({
  id,
  name,
  area,
  age: 30,
  interests: ["hiking"],
});

test("a member whose record joined 30 days ago keeps that join time in state", async () => {
  const w = new Mini([person("host", "Anna Reed", "Williamsburg"), person("inviter", "Cam Fox", "Williamsburg")], {
    inlineJudge: holdEveryItem.inline,
    plans: false,
  });
  await w.onboard("host", "inviter");
  w.clock.advance(8 * DAY);
  w.add(person("old", "Dev Singh", "Williamsburg"));
  const record = w.members.find((member) => member.id === "old")!;
  record.joinedAt = START - 30 * DAY;
  record.invitedBy = "inviter";
  await w.onboard("old");

  expect(w.net.memberList().find((member) => member.id === "old")?.joinedAt).toBe(START - 30 * DAY);
});

test("a member who joined 30 days ago gets no newcomer welcome on a fresh state", async () => {
  const w = new Mini([person("host", "Anna Reed", "Williamsburg"), person("inviter", "Cam Fox", "Williamsburg")], {
    inlineJudge: holdEveryItem.inline,
    plans: false,
  });
  await w.onboard("host", "inviter");
  w.clock.advance(8 * DAY);
  w.add(person("old", "Dev Singh", "Williamsburg"));
  const record = w.members.find((member) => member.id === "old")!;
  record.joinedAt = START - 30 * DAY;
  record.invitedBy = "inviter";
  await w.onboard("old");

  await w.run(2 * DAY);
  expect(w.net.exportState().opps.filter((row) => row.origin === "newcomer_welcome")).toHaveLength(0);
});
