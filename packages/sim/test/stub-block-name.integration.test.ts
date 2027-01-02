import { expect, test } from "vitest";
import { StubNetwork } from "../src/stubNetwork.ts";

test("blocking Annabelle does not block Anna, whose first name is a prefix", async () => {
  const members = [
    { id: "anna", name: "Anna Smith", homeCity: "sf", age: 31, prefs: { quietHours: [21, 9] } },
    { id: "annabelle", name: "Annabelle Jones", homeCity: "sf", age: 32, prefs: { quietHours: [21, 9] } },
    { id: "bea", name: "Bea Lee", homeCity: "sf", age: 30, prefs: { quietHours: [21, 9] } },
  ];
  const blocked: [string, string][] = [];
  const stub = new StubNetwork({ seed: 1, randomIntros: false });
  stub.init({
    clock: { now: () => Date.UTC(2026, 10, 4, 18, 0, 0) },
    snapshot: () => ({ members, facets: [], presence: [] }),
    send: () => undefined,
    log: () => undefined,
    recordBlock: (from: string, to: string) => blocked.push([from, to]),
    recordProposal: () => undefined,
    recordMeeting: () => undefined,
  } as never);
  const say = (memberId: string, body: string) =>
    stub.onInbound({ memberId, body } as never);
  await say("anna", "hi");
  await say("annabelle", "hi");
  await say("bea", "hi");
  await say("bea", "block Annabelle Jones");
  expect(blocked).toEqual([["bea", "annabelle"]]);
});
