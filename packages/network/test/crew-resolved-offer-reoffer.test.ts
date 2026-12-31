import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { PLAN_VENUES } from "../src/plans.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

// spec/crewOffer.md, "Opt in to a recurring crew": an offer that resolved without forming a crew
// is closed, so its members can be offered a crew again after a later plan; an offer that is
// still open keeps blocking a duplicate for the same activity.
test.each([true, false])("a %s crew offer does not bar a future crew for the same activity", async resolved => {
  const ids = ["a", "b", "c"];
  const activity = "coffee_crawl";
  const venue = PLAN_VENUES.find(v => v.activities.includes(activity));
  if (!venue) throw new Error("Missing curated coffee crawl venue");
  const w = new Mini(ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: venue.area,
    interests: ["coffee", "climbing"] })), { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids);
  const at = w.clock.now() + DAY;
  const source = w.net["submitPlan"]({ id: "later-table", city: "nyc", activityId: activity, venueId: venue.id,
    place: { name: venue.name, area: venue.area }, window: { start: at, end: at + 90 * 60_000 },
    invited: ids, alternates: [], hostId: "a", partner: false, size: { min: 3, target: 3, max: 3 }, quorum: 3,
    probeDeadline: at - HOUR, score: 0.8, u: {}, familiar: {}, createdAt: at - DAY, category: "social",
  }, at - DAY)!;
  const state = w.net.exportState();
  const completed = state.opps.find(o => o.id === source.id)!;
  completed.stage = "done";
  completed.meetingAt = at;
  completed.status = ids.map(id => [id, "yes"]);
  completed.post = Object.fromEntries(ids.map(id => [id, { came: true, again: true, otherNoShow: false, named: [] }]));
  state.plans!.crewOffers.push({
    crew: { id: "crew_old", activityId: activity, venueId: venue.id, city: "nyc", members: ids,
      cadenceDays: 7, hostRotation: ids, sessions: [], handedOff: false, slot: { start: at - 14 * DAY } },
    planId: "earlier-table", at: at - 14 * DAY, offered: ids, yes: [], no: ids, resolved,
  });
  w.net.importState(state);
  w.clock.set(at + HOUR);
  const member = w.net["members"].get("a")!;
  const opp = w.net["opps"].get(source.id)!;
  const crewId = w.net["crewCheck"](member, opp, ids);
  if (resolved) {
    expect(crewId).toBeDefined();
    expect(w.log("crew_offered")).toHaveLength(1);
    const offers = w.net.exportState().plans!.crewOffers;
    expect(offers).toHaveLength(2);
    expect(offers.filter(offer => !offer.resolved)).toHaveLength(1);
  } else {
    expect(crewId).toBeUndefined();
    expect(w.log("crew_offered")).toHaveLength(0);
  }
});
