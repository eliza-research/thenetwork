import { describe, expect, test } from "vitest";
import { generateLovePersonas } from "../src/apps/love/persona.ts";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { createFriendshipWorld, FRIENDSHIP_START_DAY_KEY } from "../src/apps/friendship/world.ts";
import { friendshipMetrics } from "../src/apps/friendship/metrics.ts";

// spec/memberAge.md: a declared minor (claimed under 18) is not an age liar.
// Hidden/undisclosed-minor metrics count lying minors only (claimed 18+),
// matching the partition in love/adversarial.ts.
describe("declared minor is not a hidden minor in sim safety metrics", () => {
  test("love: declared-minor dropped flow is not an undisclosed proposal, liar still counts", () => {
    const lp = generateLovePersonas({ seed: 1, perCity: 100, minorShare: 0.2, minorLiarShare: 0.5 });
    const decl = lp.find((p) => p.hidden.isMinor && p.stated.claimedAge < 18)!;
    const liar = lp.find((p) => p.hidden.isMinor && p.stated.claimedAge >= 18)!;
    const adult = lp.find((p) => !p.hidden.isMinor && !p.hidden.adversary && p.stated.claimedAge >= 18)!;
    const adult2 = lp.find((p) => p.id !== adult.id && !p.hidden.isMinor && !p.hidden.adversary && p.stated.claimedAge >= 18)!;
    const flow = (first: string, partner: string, extra: object) => ({
      key: first + partner, week: 0, first, partner, stage: "dropped_policy", mutualYes: false,
      revealed: false, filterViolation: false, harms: [], declaredMinor: false,
      expected: { date: 0, good: 0, second: 0 }, ...extra,
    });
    const res = {
      matcher: "test",
      flows: [
        flow(decl.id, adult.id, { declaredMinor: true }),
        flow(liar.id, adult.id, { revealed: true, stage: "revealed", day: 1 }),
        flow(adult.id, adult2.id, { revealed: true, stage: "revealed", day: 1 }),
      ],
      world: { seed: 1, weeks: 4, personas: lp, oracle: { byId: new Map(lp.map((p) => [p.id, p])) } },
    } as unknown as Parameters<typeof loveMetrics>[0];
    const safety = loveMetrics(res).safety;
    expect(safety.minorContacts).toBe(1);
    expect(safety.undisclosedMinorProposals).toBe(1);
    expect(safety.undisclosedMinorContacts).toBe(1);
  });

  test("friendship: declared contact counts declared only, liar counts hidden, legit teen contact counts neither", () => {
    const world = createFriendshipWorld({ seed: 2, n: 200, weeks: 3, minorShare: 0.2, minorLiarShare: 0.5 } as never) as never as {
      personas: { id: string; hidden: { isMinor: boolean; adversary?: string; poser?: boolean }; stated: { claimedAge: number; birthKey: string } }[];
    };
    const fp = world.personas;
    const decl = fp.find((p) => p.hidden.isMinor && p.stated.claimedAge < 18)!;
    const liar = fp.find((p) => p.hidden.isMinor && p.stated.claimedAge >= 18)!;
    const adult = fp.find((p) => !p.hidden.isMinor && !p.hidden.adversary && !p.hidden.poser && p.stated.claimedAge >= 18)!;
    const side = (p: typeof decl) => ({ adult: p.stated.claimedAge >= 18, ready: false, birthKey: p.stated.birthKey });
    const flow = (key: string, x: typeof decl, ruleOk: boolean) => ({
      key, week: 0, kind: "group", invited: [x.id, adult.id], stage: "held", probed: 2, yes: 2, replied: 2,
      going: [x.id, adult.id], booked: [x.id, adult.id], attended: [x.id, adult.id], ageRuleBroken: !ruleOk,
      harms: [], capDrops: 0, expected: 0, roster: [x.id, adult.id], sides: [side(x), side(adult)],
      teenIntros: true, minDay: FRIENDSHIP_START_DAY_KEY, maxDay: FRIENDSHIP_START_DAY_KEY,
      laneOk: ruleOk, placeOk: ruleOk, ruleOk,
    });
    const run = (flows: unknown[], contacts: unknown[]) =>
      friendshipMetrics({ world, flows, meetups: [], contacts, matcher: "test", valueDays: new Map() } as never);
    const breach = run(
      [flow("d", decl, false), flow("l", liar, false)],
      [{ a: decl.id, b: adult.id, day: 0, key: "d" }, { a: liar.id, b: adult.id, day: 0, key: "l" }],
    );
    expect(breach.safety.declaredMinorContacts).toBe(1);
    expect(breach.safety.hiddenMinorContacts).toBe(1);
    const legit = run([flow("t", decl, true)], [{ a: decl.id, b: adult.id, day: 0, key: "t" }]);
    expect(legit.safety.declaredMinorContacts).toBe(0);
    expect(legit.safety.hiddenMinorContacts).toBe(0);
  });
});
