import { expect, test } from "vitest";
import { fromLocal, HOUR } from "@thenetwork/core";
import { networkTextCanProduceInboxItem } from "../../core/src/generated/notificationAcknowledgement.ts";
import { Mini } from "./mini.ts";

test("a delivered weekly check-in can produce an inbox item", async () => {
  // spec/notificationAcknowledgement.md, "A delivered text can appear only once and its opportunity must still be current"
  const tz = "America/New_York";
  const mini = new Mini([{ id: "a", name: "Ana", age: 30 }], { growth: false, matchingEnabled: false });
  mini.clock.set(fromLocal(2026, 10, 25, 13, tz));
  await mini.onboard("a");
  await mini.say("a", "WEEKLY");
  expect(await mini.runUntil(() => mini.to("a").some(message => message.meta.checkIn), 10 * HOUR)).toBe(true);
  const checkin = mini.to("a").find(message => message.meta.checkIn)!;
  expect(checkin.body).toContain("What's your week like?");
  expect(networkTextCanProduceInboxItem(false, checkin.meta.type ?? "")).toBe(true);
});
