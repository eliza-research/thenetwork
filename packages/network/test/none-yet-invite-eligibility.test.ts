import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

describe("unmet request invite eligibility and pending questions", () => {
  test("an unmet request does not offer an invite when the member cannot invite, and still offers one when eligible", async () => {
    const runCase = async (prepare: (w: Mini) => void) => {
      const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint", interests: ["climbing"] }], { growth: true });
      w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
      await w.onboard("r");
      await w.run(DAY);
      prepare(w);
      await w.say("r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
      expect(await w.runUntil(() => w.to("r").some(s => /couldn't find someone/.test(s.body)), 2 * DAY)).toBe(true);
      const msg = w.to("r").find(s => /couldn't find someone/.test(s.body))!;
      return { body: msg.body, awaiting: w.net.memberList().find(m => m.id === "r")?.awaiting?.kind };
    };

    const outOfInvites = await runCase(w => {
      const now = w.clock.now();
      const saved = w.net.exportState();
      saved.members.find(m => m.id === "r")!.invites = [now - DAY, now - 2 * DAY, now - 3 * DAY];
      w.net.importState(saved);
    });
    expect(outOfInvites.body).not.toMatch(/invite/i);
    expect(outOfInvites.awaiting).not.toBe("growth");

    const blockedInvites = await runCase(w => {
      const saved = w.net.exportState();
      saved.members.find(m => m.id === "r")!.invitesBlockedUntil = w.clock.now() + 7 * DAY;
      w.net.importState(saved);
    });
    expect(blockedInvites.body).not.toMatch(/invite/i);
    expect(blockedInvites.awaiting).not.toBe("growth");

    const eligible = await runCase(() => {});
    expect(eligible.body).toMatch(/invite/i);
    expect(eligible.awaiting).toBe("growth");
  });

  test("an unmet request does not offer an invite or overwrite a pending probe awaiting state", async () => {
    const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint", interests: ["climbing"] }], { growth: true });
    w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
    await w.onboard("r");
    await w.run(DAY);

    await w.say("r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    expect(await w.runUntil(() => w.to("r").some(s => /couldn't find someone/.test(s.body)), 2 * DAY)).toBe(true);

    const saved = w.net.exportState();
    const rae = saved.members.find(m => m.id === "r")!;
    rae.awaiting = { kind: "probe", oppId: "opp-open-1", at: w.clock.now() };
    const req = saved.requests.find(r => r.memberId === "r")!;
    req.lastTry = w.clock.now();
    w.net.importState(saved);

    const from = w.mark();
    await w.say("r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    const reply = w.to("r", from).find(s => /couldn't find someone/.test(s.body));
    expect(reply).toBeDefined();
    expect(reply!.body).not.toMatch(/invite/i);
    expect(w.net.memberList().find(m => m.id === "r")?.awaiting).toEqual(
      expect.objectContaining({ kind: "probe", oppId: "opp-open-1" }),
    );
  });

  const seedDeferredNoneYet = async (reqId: string, mutate: (saved: ReturnType<Mini["net"]["exportState"]>, now: number) => void) => {
    const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint", interests: ["climbing"] }], { growth: true });
    w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
    await w.onboard("r");
    await w.run(DAY);
    const now = w.clock.now();
    const raeMember = w.members.find(m => m.id === "r")!;
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit" }).format(now));
    raeMember.prefs!.quietHours = [hour, (hour + 2) % 24];
    const saved = w.net.exportState();
    saved.requests.push({ id: reqId, memberId: "r", at: now - HOUR, kind: "people", category: "hobby", tags: ["climbing"], outcome: "none" });
    saved.deferred.push({
      memberId: "r",
      body: "I couldn't find someone for a climbing partner this time. I'll keep an eye out. If you know someone who'd be great for it, reply with their first name and I'll send you an invite to pass on.",
      meta: { type: "info" },
      kind: "info",
      o: { hook: { t: "none_yet", requestId: reqId, growth: true } },
      timing: "logistics",
    });
    mutate(saved, now);
    w.net.importState(saved);
    return w;
  };

  test("a deferred none_yet growth invite does not flush after invite eligibility is lost", async () => {
    const w = await seedDeferredNoneYet("rq-deferred-none-yet", (saved, now) => {
      saved.members.find(m => m.id === "r")!.invites = [now - DAY, now - 2 * DAY, now - 3 * DAY];
    });
    const from = w.mark();
    await w.run(24 * HOUR);
    expect(w.to("r", from).some(s => /reply with their first name/i.test(s.body))).toBe(false);
  });

  test("a deferred none_yet growth invite preserves an open probe awaiting state when it sends", async () => {
    const w = await seedDeferredNoneYet("rq-deferred-probe-keep", (saved, now) => {
      saved.members.find(m => m.id === "r")!.awaiting = { kind: "probe", oppId: "opp-open-2", at: now };
    });
    const from = w.mark();
    await w.run(24 * HOUR);
    expect(w.to("r", from).some(s => /reply with their first name/i.test(s.body))).toBe(true);
    expect(w.net.memberList().find(m => m.id === "r")?.awaiting).toEqual(
      expect.objectContaining({ kind: "probe", oppId: "opp-open-2" }),
    );
  });
});
