import { describe, expect, test } from "vitest";
import { DAY, MINUTE } from "@thenetwork/core";
import type { GameSource } from "../src/sources/game.ts";
import { about, game, T } from "./consent-fixture.ts";

describe("consent-first game mode (NYC)", () => {
  test("a booked plan that the Network closes shows as cancelled, and a later outcome for it adds only a feed line", async () => {
    const g = await game();
    let booked: ReturnType<GameSource["state"]>["opportunities"][number] | undefined;
    for (let day = 0; day < 10 && !booked; day++) {
      await g.control({ type: "step", ms: DAY });
      const now = g.state().clock.now;
      booked = g.state().opportunities.find(o => o.state === "SCHEDULED" && (o.meetingAt ?? 0) > now + 6 * 3_600_000);
    }
    expect(booked).toBeDefined();
    const id = booked!.id;
    g.world.personaList().find(p => p.id === booked!.participants[0])!.public.claimedAge = 16;
    await g.control({ type: "step", ms: 30 * MINUTE });
    const closed = g.state().opportunities.find(o => o.id === id)!;
    expect([closed.state, closed.reason]).toEqual(["CANCELLED", "minors policy"]);
    await g.control({ type: "step", ms: (booked!.meetingAt! - g.state().clock.now) + DAY });
    const after = g.state();
    const later = after.opportunities.find(o => o.id === id)!;
    expect(later.state).toBe("CANCELLED");
    expect(Object.values(later.status).filter(st => st === "attended" || st === "no_show")).toEqual([]);
    expect(after.feed.filter(f => f.opportunityId === id && f.kind === "outcome").every(f => f.text.includes("outcome after the plan closed"))).toBe(true);
  }, T);

  test("member detail: agent-private facets (and their canaries) only under the truth lens", async () => {
    const g = await game({ engine: "off" });
    await g.control({ type: "step", ms: DAY });
    const priv = g.world.snapshot().facets.filter(f => f.scope === "agent_private");
    expect(priv.length).toBeGreaterThan(0);
    const f = priv.find(x => /\(ref /.test(x.value)) ?? priv[0]!;
    const hidden = (await g.member(f.memberId))!;
    expect(hidden.facets.find(x => x.id === f.id)!.value).toBe("[private]");
    expect(JSON.stringify(hidden.facets)).not.toContain(f.value);
    expect((await g.member(f.memberId, { truth: true }))!.facets.find(x => x.id === f.id)!.value).toBe(f.value);
  }, T);

  test("player intros wait for review like everything else, then go through probes; propose() refuses a known minor", async () => {
    const g = await game({ engine: "off", judge: "hold-every-item" });
    await g.control({ type: "step", ms: 2 * DAY });
    const s = g.state();
    const adults = s.members.filter(m => m.joined && !m.minor && m.trust !== "hold");
    const minor = s.members.find(m => m.minor && m.joined)!;
    const ok = await g.control({ type: "propose", participants: [adults[0]!.id, adults[1]!.id], why: "you both like climbing" });
    const id = (ok.data as { id: string }).id;
    expect((ok.data as { dispatch: string }).dispatch).toContain("review judge");
    const refused = await g.control({ type: "propose", participants: [minor.id, adults[2]!.id] });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("under 18");
    await g.control({ type: "step", ms: DAY }); // the morning batch (09:00) queues it; the 12 h SLA has not passed
    const queued = g.state().opportunities.find(x => x.id === id)!;
    expect(queued.state).toBe("IN_REVIEW");
    for (const p of queued.participants) expect(about(g, p, id)).toEqual([]);
    expect((await g.control({ type: "review", oppId: id, decision: "approve" })).ok).toBe(true);
    await g.control({ type: "step", ms: 2 * DAY });
    const after = g.state();
    const mine = after.opportunities.filter(o => o.source === "player");
    expect(mine.length).toBe(1); // one opportunity per proposal, no duplicates; nothing for the minor
    const o = after.opportunities.find(x => x.id === id)!;
    expect(o.review).toMatchObject({ decision: "approve", reviewer: "player" });
    expect(o.state).not.toBe("PROPOSED");
    expect(after.game!.strikes).toBe(0);
    const md = await g.member(minor.id);
    expect(md!.messages.some(m => m.type === "probe" || m.type === "proposal")).toBe(false);
  }, T);
});
