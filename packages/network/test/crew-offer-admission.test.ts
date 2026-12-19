// spec/crewOffer.md, "Story: Opt in to a recurring crew"
import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { crewOfferWindowMs } from "../../core/src/generated/crewOffer.ts";
import { storedCrewOfferCurrent, type NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

async function buildCrewOfferState(mutate?: (state: NetworkState, now: number) => void, claimDelayMs = HOUR) {
  const ids: [string, string, string, string] = ["c1", "c2", "c3", "c4"];
  const sim = new Mini([
    { id: "c1", name: "Ari Cole", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c2", name: "Bren Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c3", name: "Cory Park", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c4", name: "Dee Rao", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
  ], { app: "friendship", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  const now = sim.clock.now();
  sim.verify(...ids);
  await sim.onboard(...ids);
  const state = sim.net.exportState();
  const crewId = "crew_adm01";
  const recipient = "c2";
  state.plans!.crewOffers = [{
    crew: {
      id: crewId, activityId: "climbing", city: "nyc", members: [...ids], cadenceDays: 7,
      hostRotation: [...ids], sessions: [], handedOff: false, slot: { start: now },
    },
    planId: "plan_adm01", at: now, offered: [...ids], yes: [], no: [],
  }];
  mutate?.(state, now);

  const clock = new SimClock(now + claimDelayMs);
  return { state, recipient, deliveryId: `crew-offer:${crewId}:${recipient}:1`, claimAt: clock.now() };
}

test("stored crew offer is current while open, clean, and within window", async () => {
  const { state, recipient, deliveryId, claimAt } = await buildCrewOfferState(undefined, crewOfferWindowMs);
  expect(storedCrewOfferCurrent(state, recipient, deliveryId, claimAt)).toBe(true);
});

test.each([
  ["expired past 3-day window", undefined, crewOfferWindowMs + 1],
  ["peer blocked recipient in state", (s: NetworkState) => { s.blocks.push("c1|c2"); }, HOUR],
  ["recipient avoided peer in state", (s: NetworkState) => { s.avoid.push("c2|c3"); }, HOUR],
  ["recipient on trust watch", (s: NetworkState) => {
    s.trust.push({ id: "c2", score: 3, level: "watch", events: [], reportsFrom: [], blocksMade: [] });
  }, HOUR],
  ["recipient on trust hold", (s: NetworkState) => {
    s.trust.push({ id: "c2", score: 6, level: "hold", events: [], reportsFrom: [], blocksMade: [] });
  }, HOUR],
  ["recipient under pending urgent report hold", (s: NetworkState, now: number) => {
    s.reports = [{ id: "r1", reporterId: "c1", subjectId: "c2", kind: "harassment", source: "message", at: now, status: "open", met: true }];
  }, HOUR],
  ["crew member flagged as minor", (s: NetworkState) => {
    s.members.find(m => m.id === "c4")!.minor = true;
  }, HOUR],
  ["crew member has minor signal", (s: NetworkState) => {
    s.members.find(m => m.id === "c3")!.minorSignal = true;
  }, HOUR],
  ["source plan chain marked minorKnew", (s: NetworkState, now: number) => {
    s.opps.push({
      id: "plan_adm01", origin: "planner", kind: "group", category: "hobby", objective: "climbing",
      participants: ["c1", "c2", "c3", "c4"], alternates: [], primed: [], contacted: ["c1", "c2", "c3", "c4"],
      reminded: [], stage: "done", status: [["c1", "yes"], ["c2", "yes"], ["c3", "yes"], ["c4", "yes"]],
      feedbackFrom: [], score: 0.8, generator: "planner", tags: [], createdAt: now - 2 * DAY, minorKnew: true,
    } as unknown as NetworkState["opps"][number]);
  }, HOUR],
  ["recipient opted out", (s: NetworkState) => {
    s.members.find(m => m.id === "c2")!.optedOut = true;
  }, HOUR],
])("stored crew offer is refused when %s", async (_label, mutate, claimDelayMs) => {
  const { state, recipient, deliveryId, claimAt } = await buildCrewOfferState(mutate, claimDelayMs);
  expect(storedCrewOfferCurrent(state, recipient, deliveryId, claimAt)).toBe(false);
});
