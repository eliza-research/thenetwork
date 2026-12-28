import { expect, test } from "vitest";
import { MemoryStore, runStored } from "../src/store.ts";
import { Mini } from "./mini.ts";

test("a restored cofounder reply saves only stated details and opens no goal", async () => {
  const w = new Mini([{ id: "a", name: "Amira Lynn", age: 33 }], { app: "career" });
  await w.onboard("a");
  const store = new MemoryStore();
  const saved = w.net.exportState();
  const ts = w.clock.now();
  saved.members[0]!.awaiting = { kind: "cofounder_intake", at: ts };
  saved.members[0]!.cofounderIntake = { details: {}, asked: 1 };
  await store.save(saved);
  const goals: string[] = [];
  const body = "I'm a non-technical founder looking for a developer. Not full time, nights and weekends for now. Not launched, just an idea. Not local only, remote ok.";
  await runStored(w.net, store, n => n.onInbound({ id: "reply", memberId: "a", body, ts, channel: "sms" }, intent => goals.push(intent.id)));
  const member = (await store.load())!.members[0]!;
  expect(goals).toEqual([]);
  expect(member.awaiting?.kind).not.toBe("cofounder_intake");
  expect(member.appTags?.map(tag => tag.tag).filter(tag => tag.startsWith("cofounder:")).sort()).toEqual([
    "cofounder:commitment:nights_and_weekends", "cofounder:remote:yes", "cofounder:role:business",
    "cofounder:seeking:technical", "cofounder:stage:idea",
  ]);
});
