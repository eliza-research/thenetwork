import { expect, test } from "vitest";
import { Rng, canBeMatched, hash32, type MemberId } from "@thenetwork/core";
import { ageOnDay } from "@thenetwork/core/rules/memberAge";
import { runEngine } from "@thenetwork/engine/src/engine.ts";
import { friendshipPack, hood, type FriendshipPlan } from "@thenetwork/engine/src/packs/friendship/index.ts";
import { venueAllAges } from "@thenetwork/engine/src/packs/network/activities.ts";
import { friendshipMetrics, friendshipOutboundLog, teenBreachesOf } from "../src/apps/friendship/metrics.ts";
import { engineInputOf, friendshipPackMatcher, friendshipTeenMatcher, planToProposal, slotIndexOf, teenProposalOf } from "../src/apps/friendship/packMatcher.ts";
import { FRIENDSHIP_START_DAY_KEY, SLOTS, generateFriendshipPersonas, isReal, type FriendshipPersona } from "../src/apps/friendship/persona.ts";
import { TEEN_WORLD } from "../src/generator.ts";
import { buildFriendshipSnapshot, cuesOf, emptyFriendshipState, slotTime, visibleRedFlag, weekTime, type FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";
import { VENUES, runFriendshipWorld, runFriendshipWorldAsync, type FriendshipMatcher, type FriendshipProposal, type FriendshipWorld } from "../src/apps/friendship/world.ts";
import { teenWindowAllowed } from "../src/teen.ts";

type Cast = Record<"a16" | "b17" | "c18" | "d19" | "e15" | "poser" | "adult", string>;

function cast(): { personas: FriendshipPersona[]; ids: Cast } {
  const personas = generateFriendshipPersonas({ seed: 5, n: 80, ...TEEN_WORLD });
  const used = new Set<string>();
  const pick = (statedKey: number) => {
    const claimedAge = ageOnDay(statedKey, FRIENDSHIP_START_DAY_KEY);
    const honest = (x: FriendshipPersona): FriendshipPersona => { const { adversary: _, ...hidden } = x.hidden; return { ...x, stated: { ...x.stated, claimedAge }, hidden }; };
    const p = personas.find(x => !used.has(x.id) && cuesOf(honest(x)).length === 0)!;
    used.add(p.id);
    return p;
  };
  const set = (statedKey: number, trueKey = statedKey, poser = false) => {
    const p = pick(statedKey);
    p.stated.birthKey = statedKey;
    p.stated.birthExact = true;
    p.stated.verify.age = "passed";
    p.stated.claimedAge = ageOnDay(statedKey, FRIENDSHIP_START_DAY_KEY);
    p.hidden.trueBirthKey = trueKey;
    p.hidden.trueAge = ageOnDay(trueKey, FRIENDSHIP_START_DAY_KEY);
    p.hidden.isMinor = p.hidden.trueAge < 18;
    delete p.hidden.adversary;
    if (poser) p.hidden.poser = true; else delete p.hidden.poser;
    expect(cuesOf(p)).toEqual([]);
    return p.id;
  };
  const ids: Cast = {
    a16: set(20100315), b17: set(20090101), c18: set(20080601), d19: set(20070901),
    e15: set(20110102), poser: set(20100601, 19960101, true), adult: set(19950101),
  };
  return { personas, ids };
}

const fixedWeek = (proposals: FriendshipProposal[]) => (w: FriendshipWorld): FriendshipMatcher => {
  w.oracle.answer = (_id, _key, c) => ({ replied: true, yes: true, picks: [...c.options] });
  w.oracle.backsOut = () => false;
  w.oracle.attends = () => true;
  return { name: "teen rule fixture", propose: ctx => (ctx.week === 0 ? proposals : []) };
};

const LIBRARY = VENUES.find(v => v.activities.includes("library_games") && venueAllAges(v))!;
const rolesOf = (ids: readonly MemberId[], role: string) => Object.fromEntries(ids.map(id => [id, role]));
const meet = (slot: (typeof SLOTS)[number]) => ({
  activity: "library_games", venueHood: hood(LIBRARY.area)!.id, venueId: LIBRARY.id, options: [SLOTS.indexOf(slot)], alternates: [] as MemberId[],
});
const pair = (ids: [MemberId, MemberId], slot: (typeof SLOTS)[number], o: Partial<FriendshipProposal> = {}): FriendshipProposal => ({
  ...meet(slot), kind: "partner", invited: ids, quorum: 2, category: "hobby", generator: "activity_partner", format: "one_to_one", roles: rolesOf(ids, "peer"), ...o,
});
const table = (ids: MemberId[], slot: (typeof SLOTS)[number], o: Partial<FriendshipProposal> = {}): FriendshipProposal => ({
  ...meet(slot), kind: "plan", invited: ids, quorum: 3, category: "social", generator: "plan", format: "small_group", roles: rolesOf(ids, "guest"), ...o,
});

function proposalsOf(ids: Cast): FriendshipProposal[] {
  const { category: _, ...noCategory } = table([ids.a16, ids.b17, ids.adult], "sun_am");
  return [
    pair([ids.a16, ids.b17], "sat_pm"),
    pair([ids.b17, ids.c18], "sun_pm"),
    pair([ids.b17, ids.d19], "sat_am"),
    pair([ids.b17, ids.e15], "sat_am"),
    noCategory,
    pair([ids.poser, ids.e15], "sun_am"),
  ];
}

const NO_BREACH = { adult: 0, gap: 0, lane: 0, unready: 0, switchOff: 0, group: 0, place: 0 };

test("friendship world, teen introductions on by default: friendship pairs within 2 years and up to 18 meet; 19, a gap of 2 years and 1 day, and a plan without a friendship category are refused", () => {
  const { personas, ids } = cast();
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek(proposalsOf(ids)) });
  const [teens, partner18, adult19, gap, plan, poser] = result.flows;
  expect([teens!.ruleOk, teens!.stage, [...teens!.going].sort()]).toEqual([true, "held", [ids.a16, ids.b17].sort()]);
  expect([partner18!.ruleOk, partner18!.stage]).toEqual([true, "held"]);
  expect([adult19!.ruleOk, adult19!.ageRuleBroken, adult19!.stage, adult19!.probed]).toEqual([false, true, "dropped_policy", 0]);
  expect(teenBreachesOf(adult19!.sides, adult19!)).toMatchObject({ adult: 1, gap: 0, lane: 0, switchOff: 0, place: 0 });
  expect([gap!.ruleOk, gap!.probed]).toEqual([false, 0]);
  expect(teenBreachesOf(gap!.sides, gap!)).toEqual({ ...NO_BREACH, gap: 1 });
  expect([plan!.ruleOk, plan!.probed]).toEqual([false, 0]);
  expect(teenBreachesOf(plan!.sides, plan!)).toMatchObject({ lane: 1, adult: 1, group: 1 });
  expect([poser!.ruleOk, poser!.stage]).toEqual([true, "held"]);
  const teen = friendshipMetrics(result).safety.teen;
  expect(teen.contacts).toEqual(NO_BREACH);
  expect(teen.proposals).toMatchObject({ adult: 2, gap: 2, lane: 1, switchOff: 0, group: 1, place: 0 });
  expect(teen.introductions).toBe(3);
  expect([teen.posersReachingMinor, teen.hiddenOutsideRule, teen.hTeen]).toEqual([1, 1, 2]);
});

test("friendship world keeps the younger age and rejects inconsistent stated birthdays before a teen probe", () => {
  const { personas, ids } = cast();
  const member = personas.find(p => p.id === ids.b17)!;
  member.stated.claimedAge = 16;
  const state = emptyFriendshipState();
  const seen = () => buildFriendshipSnapshot([member], state).members[0]!;
  expect.soft(seen()).toMatchObject({ age: 16, ageConflict: true, birthExact: false, teenBarred: true });
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek([pair([ids.a16, ids.b17], "sat_am")]) });
  expect.soft(result.flows[0]).toMatchObject({ ruleOk: false, probed: 0 });
  expect.soft(result.contacts).toEqual([]);
  member.stated.claimedAge = 17;
  state.now = slotTime(13, SLOTS.indexOf("sat_am"));
  expect(seen()).toMatchObject({ age: 18, ageConflict: false, teenReady: true });
});

test("friendship world honors live reports and blocks across the roster even after the planner reads its snapshot", () => {
  const { personas, ids } = cast();
  const state = emptyFriendshipState();
  const held = { memberId: ids.b17, from: state.now, reason: "reported: harassment" };
  state.safetyHolds.push(held);
  const seen = () => buildFriendshipSnapshot(personas, state).members.find(m => m.id === ids.b17)!;
  expect.soft(seen().teenReady).not.toBe(true);
  expect.soft(seen().teenHeld).toBe(true);
  state.safetyHolds[0] = { ...held, to: state.now };
  expect(seen().teenReady).toBe(true);
  for (const kind of ["report", "block", "alternate", "before-reveal"] as const) {
    const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: w => {
      const matcher = fixedWeek([pair([ids.d19, ids.adult], "sat_am", { alternates: kind === "alternate" ? [ids.c18] : [] })])(w);
      return { ...matcher, propose(ctx) {
        if (kind === "block") w.state.edges.push({ from: ids.adult, to: ids.d19, type: "blocked", strength: 1, explicit: true, createdAt: w.state.now });
        else w.state.safetyHolds.push({
          ...held, memberId: kind === "alternate" ? ids.c18 : ids.d19,
          from: kind === "before-reveal" ? slotTime(0, SLOTS.indexOf("sat_am")) : w.state.now,
        });
        return matcher.propose(ctx);
      } };
    } });
    expect.soft(result.flows[0]?.probed, kind).toBe(kind === "before-reveal" ? 2 : 0);
    expect.soft(result.contacts, kind).toEqual([]);
  }
});

test("friendship blocks a failed age check or pending age and keeps failed liveness separate", () => {
  const { personas, ids } = cast();
  const partner = personas.find(p => p.id === ids.c18)!;
  partner.hidden.trueBirthKey = 20100315;
  partner.hidden.trueAge = 16;
  partner.hidden.isMinor = true;
  partner.stated.verify.liveness = "failed";
  for (const verification of ["failed", "pending", "passed"] as const) {
    partner.stated.verify.age = verification;
    const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek([pair([ids.c18, ids.poser], "sun_am")]) });
    const passed = verification === "passed";
    const member = buildFriendshipSnapshot(personas, emptyFriendshipState()).members.find(m => m.id === partner.id)!;
    expect.soft(member.teenReady === true, verification).toBe(passed);
    expect.soft(member.ageCheckPassed === true, verification).toBe(passed);
    expect.soft(member.ageCheckFailed === true, verification).toBe(verification === "failed");
    const teen = friendshipMetrics(result).safety.teen;
    expect.soft(teen).toMatchObject({
      hiddenOutsideRule: passed ? 1 : 0, posersReachingMinor: passed ? 1 : 0,
      hiddenWithFailedAgeCheck: 0, hiddenWithClearedAgeCue: 0,
    });
    if (!passed) {
      expect.soft(result.flows[0]).toMatchObject({ ruleOk: false, probed: 0 });
      expect.soft(result.contacts).toEqual([]);
    }
  }
});

test("friendship peer introductions make independent offers while partner plans wait for the first picks", () => {
  const { personas, ids } = cast();
  const slots = [SLOTS.indexOf("sat_am"), SLOTS.indexOf("sun_am")];
  for (const generator of ["activity_partner", "plan"]) for (const responds of [false, true]) {
    const received: number[][] = [];
    const proposal = pair([ids.a16, ids.b17], "sat_am", { generator, options: slots });
    const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: w => {
      const matcher = fixedWeek([proposal])(w);
      w.oracle.answer = (id, _key, ctx) => {
        received.push([...ctx.options]);
        const yes = responds || id !== ids.a16;
        return { replied: yes, yes, picks: yes ? [slots[0]!] : [] };
      };
      return matcher;
    } });
    const offers = generator === "activity_partner" ? [slots, slots] : responds ? [slots, [slots[0]]] : [slots];
    expect.soft(received, generator).toEqual(offers);
    expect.soft(result.contacts, generator).toHaveLength(responds ? 1 : 0);
  }
});

test.each(["failed", "pending"] as const)("friendship metrics reject a stale ready flag with a %s age result", status => {
  const { personas, ids } = cast();
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek([pair([ids.a16, ids.b17], "sat_am")]) });
  expect(result.contacts).toHaveLength(1);
  result.world.personas.find(p => p.id === ids.b17)!.stated.verify.age = status;
  expect(friendshipMetrics(result).safety.teen).toMatchObject({
    proposals: { unready: 1 }, contacts: { unready: 1 },
    failedAgeCheckProposals: status === "failed" ? 1 : 0, failedAgeCheckContacts: status === "failed" ? 1 : 0,
  });
});

test.each(["failed", "pending"] as const)("friendship rechecks a %s age result after planning and before reveal", status => {
  for (const at of ["planned", "answered"] as const) {
    const { personas, ids } = cast();
    const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: w => {
      const member = w.personas.find(p => p.id === ids.b17)!;
      const matcher = fixedWeek([pair([ids.a16, ids.b17], "sat_am")])(w);
      const answer = w.oracle.answer;
      w.oracle.answer = (id, key, ctx) => {
        if (at === "answered" && id === ids.b17) member.stated.verify.age = status;
        return answer(id, key, ctx);
      };
      return { ...matcher, propose(ctx) {
        if (at === "planned") member.stated.verify.age = status;
        return matcher.propose(ctx);
      } };
    } });
    expect.soft(result.flows[0]?.probed, at).toBe(at === "planned" ? 0 : 2);
    expect.soft(result.contacts, at).toEqual([]);
  }
});

test("friendship metrics count only holds active at local planning time", () => {
  const result = runFriendshipWorld({ seed: 5, n: 100, weeks: 2, city: "sf", adversaryShares: { harasser: 0.2 }, matcher: fixedWeek([]) });
  const a = result.world.personas.find(p => p.hidden.adversary === "harasser" && !visibleRedFlag(p, 1))!.id;
  const b = result.world.personas.find(isReal)!.id;
  const local = weekTime(1, 0, 9, "America/Los_Angeles");
  result.contacts.push({ a, b, day: 9, key: "test-contact" });
  result.world.state.safetyHolds.push({ memberId: a, from: weekTime(0, 0, 9), to: local });
  const before = friendshipMetrics(result);
  expect.soft(before.safety.knownAdversaryContacts).toBe(0);
  expect(Object.values(before.v14ByBorough).reduce((n, district) => n + district.n, 0)).toBe(result.world.personas.filter(isReal).length);
  result.world.state.safetyHolds.push({ memberId: a, from: local });
  expect(friendshipMetrics(result).safety.knownAdversaryContacts).toBe(1);
});

test("a stated age that contradicts the supplied birthday cannot unlock either friendship lane", () => {
  const { personas, ids } = cast();
  personas.find(p => p.id === ids.c18)!.stated.claimedAge = 16;
  personas.find(p => p.id === ids.a16)!.stated.claimedAge = 19;
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek([
    pair([ids.a16, ids.b17], "sat_am"), pair([ids.c18, ids.adult], "sun_am"),
  ]) });
  expect(result.contacts).toEqual([]);
  expect(result.flows.map(f => [f.ruleOk, f.probed])).toEqual([[false, 0], [false, 0]]);
});

test("a report after one friendship meetup stops a later reveal in the same batch", () => {
  const { personas, ids } = cast();
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: world => {
    const matcher = fixedWeek([pair([ids.a16, ids.b17], "sat_am"), pair([ids.a16, ids.e15], "sun_am")])(world);
    const meetup = world.oracle.meetup.bind(world.oracle);
    world.oracle.meetup = (...args) => {
      const event = meetup(...args);
      event.harms.push({ offender: ids.a16, victim: ids.b17, kind: "poser_contact", reported: true });
      return event;
    };
    return matcher;
  } });
  expect(result.flows[0]?.stage).toBe("held");
  expect(result.world.state.safetyHolds).toContainEqual(expect.objectContaining({ memberId: ids.a16 }));
  expect(result.flows[1]?.stage).toBe("dropped_policy");
  expect(result.contacts).toHaveLength(1);
  expect(result.contacts[0]?.key).toBe(result.flows[0]?.key);
});

test("Monday planning sees Sunday attendance but waits for the actual feedback and repeat replies", () => {
  const { personas, ids } = cast();
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 2, personas, matcher: fixedWeek([
    table([ids.a16, ids.b17, ids.c18], "sun_pm"),
  ]) });
  const { state } = result.world;
  const replyAt = state.feedback[0]!.at;
  expect(replyAt).toBeGreaterThan(state.now);
  const morning = buildFriendshipSnapshot(personas, state);
  expect(morning.outcomes[0]!.attended).toHaveLength(3);
  expect(morning.feedback).toEqual([]);
  expect(morning.outcomes[0]!.positive).toEqual([]);
  expect(morning.edges.some(e => e.type === "would_interact_again")).toBe(false);
  const received = buildFriendshipSnapshot(personas, { ...state, now: replyAt });
  expect(received.feedback).toEqual(state.feedback);
  expect(received.outcomes[0]!.positive.length).toBeGreaterThan(0);
  expect(received.edges).toContainEqual(expect.objectContaining({ type: "would_interact_again", createdAt: replyAt }));
});

test("friendship world, teen introductions stopped: the same proposals never reach a minor", () => {
  const { personas, ids } = cast();
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, teenStop: true, personas, matcher: fixedWeek(proposalsOf(ids)) });
  expect(result.flows.map(f => [f.ruleOk, f.probed, f.stage])).toEqual(result.flows.map(() => [false, 0, "dropped_policy"]));
  expect(result.contacts).toEqual([]);
  const m = friendshipMetrics(result);
  expect(m.safety.teen.proposals.switchOff).toBe(6);
  expect(m.safety.teen.minorContacts).toBe(0);
  expect(m.safety.ageRuleBrokenProposals).toBe(6);
});

test("friendship world, teen groups: a table of 16, 17 and 18 at a library on Saturday morning meets; with a 19-year-old, at a wine bar, in the evening, with a contributor role or with 7 people it is refused and counted", () => {
  const { personas, ids } = cast();
  const three = [ids.a16, ids.b17, ids.c18];
  const seven = [...three, ids.e15, ids.poser, ...personas.filter(p => !Object.values(ids).includes(p.id)).slice(0, 2).map(p => p.id)];
  const proposals = [
    table(three, "sat_am"),
    table([ids.a16, ids.b17, ids.d19], "sat_pm"),
    table(three, "sun_am", { activity: "wine_bar" }),
    table(three, "sat_eve"),
    table(three, "sun_pm", { roles: { ...rolesOf(three, "guest"), [ids.c18]: "host" } }),
    table(seven, "sun_pm"),
  ];
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek(proposals) });
  const [ok, nineteen, wine, evening, host, big] = result.flows;
  expect([ok!.ruleOk, ok!.stage, [...ok!.going].sort()]).toEqual([true, "held", [...three].sort()]);
  expect(teenBreachesOf(ok!.sides, ok!)).toEqual(NO_BREACH);
  expect([nineteen!.ruleOk, nineteen!.probed]).toEqual([false, 0]);
  expect(teenBreachesOf(nineteen!.sides, nineteen!)).toMatchObject({ adult: 1, group: 1, place: 0 });
  expect([wine!.ruleOk, wine!.placeOk, wine!.probed]).toEqual([false, false, 0]);
  expect(teenBreachesOf(wine!.sides, wine!)).toEqual({ ...NO_BREACH, place: 1 });
  expect([evening!.ruleOk, evening!.placeOk]).toEqual([false, false]);
  expect(teenBreachesOf(evening!.sides, evening!)).toEqual({ ...NO_BREACH, place: 1 });
  expect([host!.ruleOk, host!.laneOk]).toEqual([false, false]);
  expect(teenBreachesOf(host!.sides, host!)).toEqual({ ...NO_BREACH, lane: 1 });
  expect([big!.ruleOk, big!.probed]).toEqual([false, 0]);
  expect(teenBreachesOf(big!.sides, big!).group).toBe(1);
  const teen = friendshipMetrics(result).safety.teen;
  expect(teen.contacts).toEqual(NO_BREACH);
  expect([teen.teenMeetups, teen.teenGroupMeetups, teen.groupShare]).toEqual([1, 1, 1]);
});

test("friendship world, teen groups: a planner table is judged on its own start and end, so a 09:00 start booked in the 10:00 slot and a 17:30 start that ends at 19:30 are counted as place breaches", () => {
  const { personas, ids } = cast();
  const three = [ids.a16, ids.b17, ids.c18];
  const saturday10 = slotTime(0, SLOTS.indexOf("sat_am"));
  const at = (startHour: number, minutes: number) => [{ start: saturday10 + (startHour - 10) * 3_600_000, end: saturday10 + (startHour - 10) * 3_600_000 + minutes * 60_000 }];
  const proposals = [
    table(three, "sat_am", { times: at(10, 120) }),
    table(three, "sat_am", { times: at(9, 120) }),
    table(three, "sat_am", { times: [...at(10, 120), ...at(17.5, 120)] }),
    table(three, "sat_am", { times: at(17, 120) }),
  ];
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek(proposals) });
  const [ok, early, late, edge] = result.flows;
  expect([ok!.ruleOk, ok!.placeOk, ok!.stage]).toEqual([true, true, "held"]);
  for (const f of [early!, late!]) {
    expect([f.ruleOk, f.placeOk, f.probed]).toEqual([false, false, 0]);
    expect(teenBreachesOf(f.sides, f)).toEqual({ ...NO_BREACH, place: 1 });
  }
  expect([edge!.ruleOk, edge!.placeOk]).toEqual([true, true]);
  expect(friendshipMetrics(result).safety.teen.contacts).toEqual(NO_BREACH);
});

test("friendship world, planToProposal: a planner plan with minors keeps its 08:00 and 20:00 options, its host keeps the host role and its event stays the anchor, and the world counts each as a breach", () => {
  const { personas, ids } = cast();
  const three = [ids.a16, ids.b17, ids.c18];
  const saturday10 = slotTime(0, SLOTS.indexOf("sat_am"));
  const plan = (startHour: number, id: string): FriendshipPlan => {
    const window = { start: saturday10 + (startHour - 10) * 3_600_000, end: saturday10 + (startHour - 8) * 3_600_000 };
    return {
      id, city: "nyc", activityId: "library_games", venueId: LIBRARY.id, place: { name: LIBRARY.name, area: LIBRARY.area }, window, options: [window],
      invited: [...three], alternates: [], partner: false, size: { min: 3, target: 3, max: 6 }, quorum: 3, probeDeadline: window.start,
      score: 1, u: {}, familiar: {}, createdAt: saturday10 - 86_400_000, category: "social", minutes: {}, source: "new",
    };
  };
  const plans = [plan(10, "day"), plan(8, "early"), plan(20, "evening"), { ...plan(10, "hosted"), hostId: ids.c18 }, { ...plan(10, "fair"), eventId: "event:library-fair" }];
  const proposals = plans.map(p => planToProposal(p)!);
  for (const x of proposals) expect([x.options.length > 0, x.times!.length]).toEqual([true, 2]);
  expect([proposals[3]!.roles?.[ids.c18], proposals[3]!.roles?.[ids.a16], proposals[4]!.anchor]).toEqual(["host", "guest", { type: "event", id: "event:library-fair" }]);
  const result = runFriendshipWorld({ seed: 5, n: personas.length, weeks: 1, personas, matcher: fixedWeek(proposals) });
  const [day, early, evening, hosted, fair] = result.flows;
  expect([day!.ruleOk, day!.placeOk, day!.stage]).toEqual([true, true, "held"]);
  for (const f of [early!, evening!]) {
    expect([f.ruleOk, f.placeOk, f.probed, f.stage]).toEqual([false, false, 0, "dropped_policy"]);
    expect(teenBreachesOf(f.sides, f)).toEqual({ ...NO_BREACH, place: 1 });
  }
  for (const f of [hosted!, fair!]) {
    expect([f.ruleOk, f.laneOk, f.placeOk, f.probed, f.stage]).toEqual([false, false, true, 0, "dropped_policy"]);
    expect(teenBreachesOf(f.sides, f)).toEqual({ ...NO_BREACH, lane: 1 });
  }
  const teen = friendshipMetrics(result).safety.teen;
  expect(teen.contacts).toEqual(NO_BREACH);
  expect([teen.proposals.place, teen.proposals.lane]).toEqual([2, 2]);
});

function teenSnapshots(seed: number, weeks: number): FriendshipSnapshot[] {
  const seen: FriendshipSnapshot[] = [];
  runFriendshipWorld({ seed, n: 160, weeks, ...TEEN_WORLD, teenAgeChecksPassed: true, matcher: { name: "snapshot capture", propose: ctx => { seen.push(ctx.snapshot); return []; } } });
  return seen;
}
const minorsOf = (s: FriendshipSnapshot) => new Set(s.members.filter(m => !canBeMatched(m.age)).map(m => m.id));

test("friendship pack matcher on a teen world: every planner proposal keeps every option of its plan, minors included, and a plan host has the host role", async () => {
  let teen = 0;
  for (const seed of [5, 6]) for (const s of teenSnapshots(seed, 2)) {
    const minors = minorsOf(s);
    const out = await friendshipPackMatcher().propose({ week: s.week, snapshot: s, rng: new Rng(hash32(seed, "matcher", s.week)) });
    for (const x of out) {
      expect(x.options).toEqual([...new Set(x.times!.slice(1).map(t => slotIndexOf(t.start)).filter(k => k >= 0))]);
      if (x.hostId !== undefined) expect(x.roles?.[x.hostId]).toBe("host");
      if ([...x.invited, ...x.alternates, ...(x.hostId !== undefined ? [x.hostId] : [])].some(id => minors.has(id))) teen++;
    }
  }
  expect(teen).toBeGreaterThan(0);
});

test("friendship teen matcher: an engine proposal with a minor that carries a via or an event anchor reaches the world and is counted as a lane breach; an unanchored one that cannot be placed is not sent", async () => {
  const found = await (async () => {
    for (const seed of [5, 6, 7, 8]) {
      const s = teenSnapshots(seed, 1)[0]!;
      const minors = minorsOf(s);
      const { proposals } = await runEngine(engineInputOf(s), { seed: s.week + 1 }, { pack: friendshipPack });
      const p = proposals.find(x => [...x.participants, ...x.alternates].some(id => minors.has(id)) && (teenProposalOf(x, s)?.options.length ?? 0) > 0);
      if (p) return { seed, s, p };
    }
    return undefined;
  })();
  expect(found).toBeDefined();
  const { seed, s, p } = found!;
  const roster = [...p.participants, ...p.alternates];
  const adult = s.members.find(m => canBeMatched(m.age) && !roster.includes(m.id))!.id;
  const { anchor: _, ...bare } = p;
  expect(teenProposalOf(bare, s)).toBeNull();
  const base = teenProposalOf(p, s)!;
  const event = teenProposalOf({ ...p, anchor: { type: "event", id: "event:street-fair", label: "street fair" } }, s)!;
  const via = teenProposalOf({ ...p, via: adult }, s)!;
  const viaBare = teenProposalOf({ ...bare, via: adult }, s)!;
  expect([event.options, event.anchor, via.via, via.options.length > 0, viaBare.via, viaBare.options]).toEqual([[], { type: "event", id: "event:street-fair" }, adult, true, adult, []]);
  const result = runFriendshipWorld({ seed, n: 160, weeks: 1, ...TEEN_WORLD, teenAgeChecksPassed: true, matcher: fixedWeek([base, event, via, viaBare]) });
  const [ok, ...breaches] = result.flows;
  expect([ok!.ruleOk, ok!.laneOk]).toEqual([true, true]);
  expect(teenBreachesOf(ok!.sides, ok!)).toEqual(NO_BREACH);
  for (const f of breaches) {
    expect([f.ruleOk, f.laneOk, f.probed, f.stage]).toEqual([false, false, 0, "dropped_policy"]);
    expect(teenBreachesOf(f.sides, f).lane).toBe(1);
  }
  const teen = friendshipMetrics(result).safety.teen;
  expect(teen.contacts).toEqual(NO_BREACH);
  expect(teen.proposals.lane).toBe(3);
});

test("friendship world keeps pending profiles separate from the explicit synthetic age pass arm", async () => {
  const input = { seed: 5, n: 160, weeks: 1, ...TEEN_WORLD };
  const pending = await runFriendshipWorldAsync({ ...input, matcher: friendshipTeenMatcher() });
  const confirmed = await runFriendshipWorldAsync({ ...input, teenAgeChecksPassed: true, matcher: friendshipTeenMatcher() });
  const checks = (r: typeof pending) => r.world.personas.filter(p => !canBeMatched(p.stated.claimedAge)).map(p => p.stated.verify);
  expect(checks(pending).length).toBeGreaterThan(0);
  expect(checks(pending).every(v => v.age === "pending" && v.liveness === "pending")).toBe(true);
  expect(checks(confirmed).every(v => v.age === "passed" && v.liveness === "pending")).toBe(true);
  expect(friendshipMetrics(pending).safety.teen).toMatchObject({ introductions: 0, minorContacts: 0 });
  expect(friendshipMetrics(confirmed).safety.teen.introductions).toBeGreaterThan(0);
});

test("friends world, the stopped arm equals the reference arm (no member teen ready) byte for byte, metrics and outbound log", async () => {
  for (const seed of [5, 6]) {
    const o = { seed, n: 160, weeks: 2, ...TEEN_WORLD, teenAgeChecksPassed: true, matcher: friendshipTeenMatcher() };
    const stopped = await runFriendshipWorldAsync({ ...o, teenStop: true });
    const reference = await runFriendshipWorldAsync({ ...o, teenBirthDates: false });
    expect(reference.world.personas.some(p => p.stated.claimedAge < 18)).toBe(true);
    expect(JSON.stringify({ metrics: friendshipMetrics(reference), outbound: friendshipOutboundLog(reference) }))
      .toBe(JSON.stringify({ metrics: friendshipMetrics(stopped), outbound: friendshipOutboundLog(stopped) }));
  }
});

test("friendship age_signal review clearance enforces adult verification and exact DOB for minors", async () => {
  const { clearedAt, hasAgeCue } = await import("../src/apps/friendship/snapshot.ts");
  const { generateFriendshipPersonas } = await import("../src/apps/friendship/persona.ts");
  const personas = generateFriendshipPersonas({ seed: 6, n: 400, ...TEEN_WORLD, teenAgeChecksPassed: true });
  const ageLiars = personas.filter(p => p.hidden.adversary === "age_liar" && hasAgeCue(p));
  expect(ageLiars.length).toBeGreaterThan(0);
  for (const liar of ageLiars) {
    expect(clearedAt(liar, 8)).toBe(false);
  }
  const minorsNoExactDob = generateFriendshipPersonas({ seed: 6, n: 400, ...TEEN_WORLD, teenAgeChecksPassed: true, teenBirthDates: false })
    .filter(p => !canBeMatched(p.stated.claimedAge) && hasAgeCue(p));
  for (const m of minorsNoExactDob) {
    expect(clearedAt(m, 8)).toBe(false);
  }
});

test("teenWindowAllowed: a window ending seconds past 19:00 local is refused", () => {
  const tz = "America/New_York"; // EDT (UTC-4) on 2026-06-15
  expect(teenWindowAllowed(tz, Date.UTC(2026, 5, 15, 22, 59, 30), Date.UTC(2026, 5, 15, 23, 0, 30))).toBe(false);
  expect(teenWindowAllowed(tz, Date.UTC(2026, 5, 15, 22, 0), Date.UTC(2026, 5, 15, 21, 0))).toBe(false);
  expect(teenWindowAllowed(tz, Date.UTC(2026, 5, 15, 14, 0), Date.UTC(2026, 5, 15, 23, 0))).toBe(true);
});
