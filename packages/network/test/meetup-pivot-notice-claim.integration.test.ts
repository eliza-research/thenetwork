// spec/meetupArrival.md, "Story: Escalate no-shows and pivot to a verified backup venue"
import { expect, test } from "vitest";
import { publicAppId, SimClock, seedVenuesForCity } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { formatBackupVenuePivot } from "../src/copy.ts";
import { meetupPivotDeliveryPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

const START_MS = Date.UTC(2026, 10, 17, 20);
const MINUTE = 60000;

test.skipIf(!pgAvailable).each([
  { name: "closed", report: "The cafe is closed today.", backup: "coordinator", primaryStatus: "suspect_closed", closureReports: 1 },
  { name: "pre-brief closure with a backup opening at the 3 pm meetup", report: "The cafe is closed today.", backup: "coordinator",
    primaryStatus: "suspect_closed", closureReports: 1, reportAt: START_MS - 45 * MINUTE, backupOpenMin: 15 * 60 },
  { name: "late closure with a backup that opened after the meetup started", report: "The cafe is closed today.", backup: "coordinator",
    primaryStatus: "suspect_closed", closureReports: 1, reportAt: START_MS + 20 * MINUTE, backupOpenMin: 15 * 60 + 15 },
  { name: "full", report: "The cafe is full.", backup: "coordinator", primaryStatus: "active", closureReports: 0 },
  { name: "current locked doors", report: "The doors are locked.", backup: "coordinator", primaryStatus: "suspect_closed", closureReports: 1 },
  { name: "current closure after an aside", report: "If it helps, the doors are locked.", backup: "coordinator", primaryStatus: "suspect_closed", closureReports: 1 },
  { name: "current hour wait", report: "Packed, hour wait.", backup: "coordinator", primaryStatus: "active", closureReports: 0 },
  { name: "historical closure and current arrival", report: "I'm here. The cafe was closed yesterday, but it's open now.", backup: "coordinator", primaryStatus: "active", closureReports: 0, arrivalOnly: true },
  { name: "conditional closure and current arrival", report: "I'm here. If the doors are locked later, what should we do?", backup: "coordinator", primaryStatus: "active", closureReports: 0, arrivalOnly: true },
  { name: "full followed by a private objection", report: "The cafe is full.", backup: "coordinator", primaryStatus: "active", closureReports: 0 },
  { name: "full followed by a private objection without another venue", report: "The cafe is full.", backup: "coordinator", primaryStatus: "active", closureReports: 0 },
  { name: "closed without a backup", report: "The cafe is closed today.", backup: "none", primaryStatus: "suspect_closed", closureReports: 1 },
  { name: "closed with a backup on the booking only", report: "The cafe is closed today.", backup: "booking", primaryStatus: "suspect_closed", closureReports: 1 },
  { name: "closed on an exact-age teen booking", report: "The cafe is closed today.", backup: "coordinator", primaryStatus: "active", closureReports: 0, teen: true },
  { name: "backup closed in the catalog before a coordinator pivot", report: "The cafe is closed today.", backup: "coordinator", primaryStatus: "suspect_closed", closureReports: 1, catalogClosure: "before report" },
  { name: "backup closed in the catalog before a booking fallback", report: "The cafe is closed today.", backup: "booking", primaryStatus: "suspect_closed", closureReports: 1, catalogClosure: "before report" },
  { name: "backup closed in the catalog before a queued move is claimed", report: "The cafe is closed today.", backup: "coordinator", primaryStatus: "suspect_closed", closureReports: 1, catalogClosure: "after queue" },
  { name: "backup closed in the catalog before a legacy queued move is claimed", report: "The cafe is closed today.", backup: "booking", primaryStatus: "suspect_closed", closureReports: 1, catalogClosure: "after queue" },
])("a signed venue report only affects the reported booking venue ($name)", async scenario => {
  const url = await migratedDb("meetup_pivot_authority");
  const reportAt = scenario.reportAt ?? START_MS - 10 * MINUTE;
  const clock = new SimClock(Math.min(reportAt, START_MS - 10 * MINUTE));
  const app = APPS.friendship;
  const birthDates = [20100315, 20090601];
  const key = "synthetic-backup-pivot-signed-turn-key";
  const phones = ["+12125550885", "+12125550886"] as const;
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550884", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter,
    networks: [{ id: "friendship:nyc", matchingEnabled: false }], env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: key },
    network: { plans: false, growth: false } });
  let http: HttpServer | undefined;
  try {
    await service.start();
    http = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    const origin = http.url;
    const rt = service.runtimes.get("friendship:nyc")!;
    const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
    const members: Spec[] = [];
    for (const [index, e164] of phones.entries()) {
      const name = index === 0 ? "Ari" : "Bren";
      const age = scenario.teen ? 16 + index : 30;
      const intakeAge = scenario.teen ? { birthDate: birthDates[index]! } : { age };
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, ...intakeAge, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error("Fixture join was refused");
      const id = joined.membership.memberId;
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, id, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      members.push({ id, name, age, area: "Williamsburg", interests: ["coffee", "climbing"], skills: ["belaying"],
        wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });
      await adapter.engaged(e164);
    }
    const ids = members.map(member => member.id);
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    if (scenario.teen) for (const [index, member] of fixture.members.entries()) {
      Object.assign(member, { birthKey: birthDates[index], birthExact: true, ageCheckPassed: true, ageConflict: false, teenBarred: false });
    }
    fixture.verify(...ids);
    await fixture.onboard(...ids);
    let oppId: string;
    if (scenario.teen) {
      await fixture.say(ids[0]!, "Can you find me a regular climbing partner?");
      const item = fixture.net.exportState().opps.find(booking => booking.participants.includes(ids[0]!) && booking.participants.includes(ids[1]!));
      if (!item) throw new Error("Fixture teen pair did not reach review");
      oppId = item.id;
    } else {
      oppId = fixture.propose(ids);
    }
    await fixture.answerProbes(ids);
    const state = fixture.net.exportState();
    const opp = state.opps.find(booking => booking.id === oppId)!;
    expect(opp.stage).toBe("scheduled");
    const template = { ...seedVenuesForCity("nyc")[0]!, allAges: true, ageMin: 0, isBarOnly: false, isAlcoholCentric: false, alcoholOptional: true };
    const hasPrivateObjection = scenario.name.startsWith("full followed by a private objection");
    const hasReplacement = scenario.name === "full followed by a private objection";
    const primary = { ...template, id: "fixture-primary-cafe", name: "Front Cafe", address: "101 Fixture Street",
      ...(hasPrivateObjection ? { noiseLevel: "quiet" as const } : {}), lastVerifiedAt: clock.now(), closureReports: 0 };
    const backup = { ...primary, id: "fixture-backup-cafe", name: "Garden Cafe", address: "102 Fixture Street",
      hours: scenario.backupOpenMin === undefined ? primary.hours : [{ weekday: 1, openMin: scenario.backupOpenMin, closeMin: 22 * 60 }] };
    const spare = { ...primary, id: "fixture-spare-cafe", name: "Courtyard Cafe", address: "103 Fixture Street" };
    const pivots = scenario.backup !== "none" && !scenario.teen && !scenario.arrivalOnly && scenario.catalogClosure !== "before report";
    const current = pivots ? backup : primary;
    Object.assign(opp, { meetingAt: START_MS, venueId: primary.id, venue: primary.name, venueArea: primary.neighborhood,
      backupVenueId: scenario.backup === "none" ? undefined : backup.id });
    if (hasPrivateObjection) {
      const candidate = (venue: typeof primary, score: number) => ({
        venue, score, rubricScore: score, budgetFitScore: 100, personaScore: 100,
        maxTravelMinutes: 5, meanTravelMinutes: 5, needsOpenCheck: false,
      });
      const candidates = [candidate(primary, 100), candidate(backup, 90), ...(hasReplacement ? [candidate(spare, 80)] : [])];
      opp.venueSuggestion = { candidates, current: candidates[0], backup: candidates[1],
        action: "propose_next", rejectedIds: ["fixture-previously-rejected"], visitedIds: ["fixture-previously-visited"], pivotsUsed: 1 };
    }
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: state.members, opps: state.opps });
      net.venues.upsertVenue(primary);
      net.venues.upsertVenue(backup);
      net.meetups.registerMeetup({ meetupId: oppId, app: app.id, city: "nyc", startMs: START_MS, participants: ids,
        primaryVenueId: primary.id, ...(scenario.backup === "coordinator" ? { backupVenueId: backup.id } : {}) });
      for (const [index, memberId] of ids.entries()) {
        rt.unit.sends.push({ id: `fixture-pivot-booking:${oppId}:${memberId}`, memberId, to: phones[index], kind: "transactional", type: "proposal", oppId,
          body: "Your meeting is booked at Front Cafe.", bookingRoster: ids, proactive: false, system: false, ts: clock.now() });
      }
    });
    expect(calls.filter(call => call.idempotencyKey.startsWith("tn:fixture-pivot-booking:"))).toHaveLength(2);
    if (scenario.teen) expect(await rt.readState(net => net.teenItemCurrent(oppId))).toBe(true);
    const primaryInCatalog = !scenario.catalogClosure || scenario.backup !== "booking" || scenario.catalogClosure === "after queue";
    if (primaryInCatalog) await rt.meetup.upsertVenue(primary);
    await rt.meetup.upsertVenue(backup);
    if (hasReplacement) await rt.meetup.upsertVenue(spare);
    if (scenario.catalogClosure) {
      if (scenario.catalogClosure === "before report") {
        expect((await rt.meetup.updateVenueStatus(backup.id, "closed_permanent"))?.venue.status).toBe("closed_permanent");
        expect((await rt.hydrateVenueContext()).venues.map(venue => venue.id)).toEqual(primaryInCatalog ? [primary.id] : []);
      } else {
        await adapter.queue.setLineSafety("review");
      }
    }
    const turn = async (messageId: string, from: string, receivedAt: number, text = scenario.report) => {
      const body = JSON.stringify({ messageId, channel: "blooio", from, to: null, transport: "imessage", receivedAt, app: publicAppId(app.id), text } satisfies TurnRequest);
      const headers = await svcSign(key, { method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(clock.now() / 1000) });
      return fetch(new URL(TURN_PATH, origin), { method: "POST", headers, body });
    };
    clock.set(reportAt);
    const receivedAt = clock.now();
    const response = await turn("synthetic-first-pivot-report", phones[0], receivedAt);
    expect(response.status).toBe(200);
    const signedReply: unknown = await response.json();
    if (!scenario.teen) expect(signedReply).toMatchObject({ outcome: "handled" });
    if (pivots) expect(signedReply).not.toMatchObject({ replies: expect.arrayContaining([expect.stringMatching(/no verified backup/)]) });
    const before = await rt.pg.load();
    if (scenario.arrivalOnly) {
      expect({
        booking: before?.opps.find(booking => booking.id === oppId),
        arrival: before?.meetups?.meetups.find(meetup => meetup.meetupId === oppId),
        primary: (await rt.meetup.listVenues("nyc")).find(venue => venue.id === primary.id),
        disruptionNotices: calls.filter(call => /^(?:Quick pivot:|Heads up:)/.test(call.text)).length,
      }).toMatchObject({
        booking: { stage: "scheduled", venueId: primary.id },
        arrival: { activeVenueId: primary.id, pivoted: false, arrivedIds: [ids[0]] },
        primary: { status: "active", closureReports: 0 },
        disruptionNotices: 0,
      });
      return;
    }
    expect(before?.opps.find(booking => booking.id === oppId)).toMatchObject({ stage: "scheduled", venueId: current.id });
    expect(before?.meetups?.meetups.find(meetup => meetup.meetupId === oppId)).toMatchObject({ activeVenueId: current.id, pivoted: pivots,
      ...(pivots ? { backupVenueId: backup.id } : {}) });
    expect(before?.venues?.venues.find(venue => venue.id === primary.id)).toMatchObject({ status: scenario.primaryStatus, closureReports: scenario.closureReports });
    const catalogPrimary = async () => (await rt.meetup.listVenues("nyc")).find(venue => venue.id === primary.id);
    if (primaryInCatalog) {
      const catalogStatus = { status: scenario.primaryStatus, closureReports: scenario.closureReports };
      expect(await catalogPrimary()).toMatchObject(catalogStatus);
      if (!scenario.teen && (scenario.closureReports > 0 || pivots) && !scenario.catalogClosure) {
        const replay = await turn("synthetic-first-pivot-report", phones[0], receivedAt);
        expect(replay.status).toBe(200);
        expect(await catalogPrimary()).toMatchObject(catalogStatus);
      }
    }
    if (scenario.teen) {
      expect(calls.filter(call => /^(?:Quick pivot:|Heads up:)/.test(call.text))).toEqual([]);
      return;
    }
    if (scenario.catalogClosure === "after queue") {
      const [queued] = await rt.scoped(tx => tx<{ id: string; status: string }[]>`select id, status from platform.outbound
        where app_id = ${app.id} and member_id = ${ids[1]} and opportunity_id = ${oppId} and body like 'Quick pivot:%'`);
      expect(queued?.status).toBe("retry_scheduled");
      expect((await rt.meetup.updateVenueStatus(backup.id, "closed_permanent"))?.venue.status).toBe("closed_permanent");
      const beforeClaim = calls.length;
      await adapter.queue.setLineSafety(undefined);
      clock.advance(4 * MINUTE);
      await rt.scoped(tx => tx`update platform.outbound set next_attempt_at = ${new Date(clock.now())} where id = ${queued!.id}`);
      await rt.deliver();
      expect(await adapter.queue.statusOf(queued!.id)).toBe("suppressed_ineligible");
      expect(calls.slice(beforeClaim).filter(call => call.text.startsWith("Quick pivot:"))).toEqual([]);
      return;
    }
    expect(calls.filter(call => call.to === phones[1] && /^(?:Quick pivot:|Heads up:)/.test(call.text)).map(call => call.text)).toEqual([
      expect.stringMatching(pivots ? /^Quick pivot: Front Cafe .*Garden Cafe/ : /^Heads up: Front Cafe was reported closed/),
    ]);
    if (hasPrivateObjection) {
      clock.advance(MINUTE);
      const previousCalls = calls.length;
      const objectionAt = clock.now();
      const objectionText = "That's too loud for me. Can we switch spots?";
      const objection = await turn("synthetic-objection-to-backup", phones[1], objectionAt, objectionText);
      expect(objection.status).toBe(200);
      const result = await objection.json();
      const after = await rt.pg.load();
      const expectedVenue = hasReplacement ? spare : backup;
      const expectedReply = hasReplacement ? spare.name : "name a public spot";
      expect(result.replies).toEqual(expect.arrayContaining([expect.stringContaining(expectedReply)]));
      expect(after?.opps.find(row => row.id === oppId)).toMatchObject({
        stage: "scheduled", venueId: expectedVenue.id, meetingAt: START_MS,
        venueSuggestion: { pivotsUsed: hasReplacement ? 2 : 1,
          rejectedIds: expect.arrayContaining(["fixture-previously-rejected", primary.id, backup.id]),
          visitedIds: ["fixture-previously-visited"] },
      });
      expect(after?.meetups?.meetups.find(row => row.meetupId === oppId)).toMatchObject({ activeVenueId: expectedVenue.id });
      const peerNotices = calls.slice(previousCalls).filter(call => call.to === phones[0]);
      expect(peerNotices).toEqual(hasReplacement ? [expect.objectContaining({ text: expect.stringContaining(spare.name) })] : []);
      expect(peerNotices.map(call => call.text).join(" ")).not.toMatch(/loud/i);
      const beforeReplay = calls.length;
      const replay = await turn("synthetic-objection-to-backup", phones[1], objectionAt, objectionText);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(result);
      expect(calls).toHaveLength(beforeReplay);
      return;
    }

    if (pivots) {
      expect(calls.filter(call => call.text.startsWith("Quick pivot:")).map(call => call.to).sort()).toEqual([...phones].sort());
      clock.advance(MINUTE);
      const sentBefore = calls.length;
      const repeat = await turn("synthetic-repeat-pivot-report", phones[1], receivedAt);
      expect(repeat.status).toBe(200);
      expect(await repeat.json()).toMatchObject({ outcome: "handled" });
      const saved = await rt.pg.load();
      expect(saved?.opps.find(booking => booking.id === oppId)).toMatchObject({ stage: "scheduled", venueId: backup.id });
      expect(saved?.venues?.venues.find(venue => venue.id === backup.id)).toMatchObject({ status: "active", closureReports: 0 });
      expect((await rt.meetup.listVenues("nyc")).find(venue => venue.id === backup.id)).toMatchObject({ status: "active", closureReports: 0 });
      expect(calls.slice(sentBefore).filter(call => /^(?:Quick pivot:|Heads up:)/.test(call.text))).toEqual([]);
    }
  } finally {
    await http?.stop(true);
    await service.close();
    await dropDb(url);
  }
});

test.skipIf(!pgAvailable).each([
  { name: "wide pre-brief", claimAt: START_MS - 85 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "in phase", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "teen venue update", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true, teen: true },
  { name: "teen venue update after a failed age check", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: false, teen: true },
  { name: "after arrival phase", claimAt: START_MS + 70 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: false },
  { name: "no-backup current", claimAt: START_MS + 20 * MINUTE, pivoted: false, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "pivoted after no-backup notice", claimAt: START_MS + 20 * MINUTE, pivoted: false, noBackup: true, pivotBeforeClaim: true, dropRecipient: false, keyed: true, sent: false },
  { name: "post-pivot no-backup current", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: true, sent: true },
  { name: "unconfirmed recipient", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: false, pivotBeforeClaim: false, dropRecipient: true, keyed: true, sent: false },
  { name: "legacy unprefixed post-pivot no-backup", claimAt: START_MS + 20 * MINUTE, pivoted: true, noBackup: true, pivotBeforeClaim: false, dropRecipient: false, keyed: false, sent: true },
] as const)(
  "a queued backup-pivot notice rechecks the phase and the venue ($name)", async scenario => {
    const url = await migratedDb("meetup_pivot_notice_claim");
    const clock = new SimClock(START_MS - 180 * MINUTE);
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const people = [
      { name: "Ari", e164: "+12125550891" },
      { name: "Bren", e164: "+12125550892" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550890", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      const teen = "teen" in scenario;
      const birthDates = [20100315, 20090601];
      for (const [index, { name, e164 }] of people.entries()) {
        const age = teen ? { birthDate: birthDates[index]! } : { age: 30 };
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, ...age, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: teen ? 16 + index : 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] });
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false, arrivalBriefs: true });
      fixture.clock.set(now);
      if (teen) for (const [index, member] of fixture.members.entries()) {
        Object.assign(member, { birthKey: birthDates[index], birthExact: true, ageCheckPassed: true });
      }
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      if (teen) await fixture.say(ids[0], "Can you find me a regular climbing partner?");
      const oppId = teen ? fixture.net.exportState().opps.find(o => o.teenRuleAt !== undefined)!.id : fixture.propose(ids);
      await fixture.answerProbes(ids);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      opp.meetingAt = START_MS;
      const meetup = saved.meetups!.meetups.find(m => m.meetupId === oppId)!;
      meetup.startMs = START_MS;
      meetup.primaryVenueId = "venue-a";
      meetup.backupVenueId = "venue-b";
      meetup.pivoted = scenario.pivoted;
      meetup.activeVenueId = scenario.pivoted ? "venue-b" : "venue-a";
      meetup.venueName = scenario.pivoted ? "Venue B" : "Venue A";
      meetup.closed = false;
      meetup.met = false;
      const noticeId = scenario.keyed
        ? `${meetupPivotDeliveryPrefix}${encodeURIComponent(meetup.activeVenueId)}:${ids[1]}:1`
        : "meetup-pivot-notice-fixture";
      const reportedVenue = scenario.pivoted ? "Venue B" : "Venue A";
      const body = scenario.noBackup
        ? `Heads up: ${reportedVenue} was reported closed and I don't have a verified backup nearby right now. Let me know if you pick another public spot nearby or want to reschedule.`
        : formatBackupVenuePivot("Venue A", "Venue B", "closed", { landmark: "near the main entrance" });
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
        rt.unit.sends.push({ id: noticeId, memberId: ids[1], to: people[1]!.e164, body, kind: "transactional",
          type: teen ? "venue_pivot" : "scheduling", oppId, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      if (teen && !scenario.sent) {
        expect(await service.verify(staff, rt, ids[0], "age", "fail", "failed after venue update")).toEqual({ ok: true });
      }
      if (scenario.pivotBeforeClaim || scenario.dropRecipient) {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const currentMeetup = current.meetups!.meetups.find(m => m.meetupId === oppId)!;
          if (scenario.pivotBeforeClaim) {
            currentMeetup.pivoted = true;
            currentMeetup.activeVenueId = "venue-b";
            currentMeetup.venueName = "Venue B";
          }
          if (scenario.dropRecipient) {
            currentMeetup.confirmed = [ids[0]];
          }
          net.importState(current);
        });
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(scenario.claimAt - clock.now());
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      expect(await adapter.queue.statusOf(noticeId)).toBe(scenario.sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(scenario.sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
