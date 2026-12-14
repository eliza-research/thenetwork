import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { DAY, SimClock, type MemberId } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { NetworkService, WORK_EMAIL_WEBHOOK_PATH } from "../service/service.ts";
import { workEmailTagValue } from "../service/work-comms.ts";

test.skipIf(!pgAvailable)("authenticated warm email STOP and age signals suppress only the bound participant and name the right app", async () => {
  const url = await migratedDb("work_email_safety");
  const clock = new SimClock(Date.UTC(2026, 10, 18, 19));
  const secret = "synthetic-verified-work-safety-webhook";
  const create = () => new NetworkService({
    url, clock, networks: [{ id: "ntwrk:nyc" }, { id: "peon:nyc" }],
    env: { PLATFORM_ENV: "dev", WORK_EMAIL_WEBHOOK_SECRET: secret },
    reviewJudge: holdEveryItem.judge, notify: false, log: () => {},
  });
  let service = create();
  const candidate = "candidate@work.example", manager = "manager@work.example";
  const peon = "peon:intro-11", ntwrk = "ntwrk:intro-12";
  const post = async (data: Record<string, unknown>, svixId?: string) => {
    const body = JSON.stringify({ type: "reply", data: { text: "STOP", ...data } });
    const time = String(Math.floor(clock.now() / 1000));
    const headers = new Headers({ "content-type": "application/json" });
    if (svixId) {
      headers.set("svix-id", svixId);
      headers.set("svix-timestamp", time);
      headers.set("svix-signature", "v1," + createHmac("sha256", secret).update(`${svixId}.${time}.${body}`).digest("base64"));
    } else headers.set("x-work-email-secret", secret);
    const response = await service.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
      method: "POST", headers, body,
    }));
    expect(response.status).toBe(200);
    return response.json();
  };
  const seed = async (appId: "ntwrk" | "peon", oppId: string, suffix: number) => {
    const app = APPS[appId], rt = service.runtimeFor(appId)!;
    const add = async (name: string, email: string, last: number) => {
      const e164 = `+121255509${last}`;
      const invitation = await service.accounts.invite(app, e164);
      const result = await service.accounts.join(app, { e164, personId: invitation?.personId ?? null }, {
        firstName: name, age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!result.ok) throw Error("Synthetic join failed");
      const id = result.membership.memberId;
      await rt.scoped(tx => tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
        values (${app.id}, ${id}, 'email', ${email}, true)`);
      return { id, e164, personId: result.membership.personId };
    };
    const a = await add("Sam", candidate, suffix);
    const b = await add("Alex", manager, suffix + 1);
    await rt.identities();
    await rt.unitOfWork(n => {
      const net = n as unknown as { fromProposal(p: Record<string, unknown>, origin: string, now: number): void };
      net.fromProposal({
        id: oppId, kind: "intro", participants: [a.id, b.id], alternates: [], city: "nyc",
        objective: "Business introduction", category: "professional", score: 0.9, generator: "test",
        window: { start: clock.now(), end: clock.now() + DAY }, createdAt: clock.now(),
        components: {}, explanations: { [a.id]: "relevant work", [b.id]: "shared goals" },
      }, "player", clock.now());
      const o = n.opps.get(oppId)!;
      o.stage = "scheduled";
      o.workIntro = {
        introId: o.id, app: app.id, channel: "WarmEmail", candidateId: a.id, managerId: b.id,
        candidateOptIn: true, managerOptIn: true, emailSentAt: clock.now(), emailMessageId: `provider-${app.id}`,
      };
    });
    const stopped = (id: MemberId) => service.runtimeFor(appId)!.readState(n => !!n.memberList().find(m => m.id === id)?.optedOut);
    return { a, b, stopped };
  };
  try {
    await service.start();
    const p = await seed("peon", peon, 51);
    const n = await seed("ntwrk", ntwrk, 53);
    await service.close();
    service = create();
    await service.start();
    clock.advance(1000);
    for (const invalid of [
      { oppId: peon }, { oppId: peon, from: "unmatched@work.example" }, { from: candidate },
      { oppId: ntwrk, from: manager, app: "peon" }, { oppId: peon, from: candidate, email_id: "provider-ntwrk" },
      { oppId: "unknown", from: manager, text: "I am 16" },
    ]) {
      expect.soft(await post(invalid)).toMatchObject({ suppressed: false, stopped: false, isMinor: false, suppressedMembers: 0, cancelledOpps: 0, minorSignalPersisted: false });
    }
    expect.soft(await p.stopped(p.a.id)).toBe(false);
    expect.soft(await p.stopped(p.b.id)).toBe(false);
    expect.soft(await n.stopped(n.a.id)).toBe(false);
    expect.soft(await n.stopped(n.b.id)).toBe(false);
    const signal = { oppId: workEmailTagValue(ntwrk), from: manager, reason: "private body" };
    expect.soft(await post(signal, "stop-1")).toMatchObject({ suppressed: true, stopped: true, isMinor: false, suppressedMembers: 1, oppId: ntwrk });
    expect.soft(await n.stopped(n.b.id)).toBe(true);
    expect.soft(await n.stopped(n.a.id)).toBe(false);
    expect.soft(await p.stopped(p.b.id)).toBe(false);
    expect.soft(await service.accounts.optedIn("ntwrk", n.b.e164)).toBe(false);
    expect.soft(await service.accounts.optedIn("peon", p.b.e164)).toBe(true);
    expect.soft(await post({ oppId: peon, from: candidate, text: "I am 16", messageId: "minor-1" }))
      .toMatchObject({ suppressed: true, stopped: true, isMinor: true, suppressedMembers: 1, oppId: peon, minorSignalPersisted: true });
    expect.soft(await p.stopped(p.a.id)).toBe(true);
    expect.soft(await service.people.minorSignalOpen(p.a.personId)).toBe(true);
    expect.soft(await service.people.minorSignalOpen(n.a.personId)).toBe(false);
    const audit = await service.audit.list({ actions: ["work_email_stop_signal", "work_email_minor_signal"] });
    expect.soft(audit.filter(e => e.ok).map(e => [e.app, e.targetId]).sort()).toEqual([["ntwrk", ntwrk], ["peon", peon]]);
    expect.soft(JSON.stringify(audit)).not.toMatch(/private body|@work\.example|I am 16/);
    const move = async (owner: typeof n.b, newE164: string, changeId: string, app: "ntwrk" | "peon" = "ntwrk") => {
      const oldE164 = owner.e164, personId = owner.personId;
      await service.people.putPhoneChange({ id: changeId, personId, app, newE164, requestedBy: "member",
        requestedAt: clock.now(), confirmedAt: null });
      expect(await service.people.movePhone({ changeId, personId, oldE164, newE164,
        oldHash: service.accounts.phoneHash(oldE164), newHash: service.accounts.phoneHash(newE164),
        now: () => clock.now() })).toBe("ok");
    };
    const next = "+12125550957";
    await move(n.b, next, "22222222-2222-4222-8222-222222222222");
    expect(await service.accounts.optedIn("ntwrk", next)).toBe(false);
    expect(await service.people.findPhone(n.b.e164)).toBeUndefined();
    clock.advance(1000);
    await service.accounts.recordConsent({ e164: next, app: "ntwrk", at: clock.now(), state: "opted_in", source: "START" });
    clock.advance(1000);
    expect.soft(await post(signal, "stop-1")).toMatchObject({ ignored: true, suppressed: false });
    expect.soft(await service.accounts.optedIn("ntwrk", next)).toBe(true);
    const movedFirst = "+12125550958";
    await move(n.a, movedFirst, "33333333-3333-4333-8333-333333333333");
    expect(await service.accounts.optedIn("ntwrk", movedFirst)).toBe(true);
    expect(await post({ ...signal, from: candidate }, "stop-2")).toMatchObject({ suppressed: true });
    expect(await service.accounts.optedIn("ntwrk", movedFirst)).toBe(false);
    const racing = "+12125550959";
    const [response] = await Promise.all([
      post({ from: manager, app: "peon", emailId: "provider-peon" }, "stop-3"),
      move(p.b, racing, "44444444-4444-4444-8444-444444444444", "peon"),
    ]);
    expect(response).toMatchObject({ suppressed: true, oppId: peon });
    expect(await service.accounts.optedIn("peon", racing)).toBe(false);
    expect(await service.accounts.optedIn("ntwrk", next)).toBe(true);
    expect(await service.sql`select app_id from platform.consent_events where e164 in (${n.a.e164}, ${n.b.e164}, ${p.b.e164})`).toHaveLength(0);
  } finally {
    await service.close();
    await dropDb(url);
  }
}, 120_000);
