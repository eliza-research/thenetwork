import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { LocalDiskPhotoStorage } from "../../platform/src/photos.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { PHOTO_TEXT } from "../service/photoIntake.ts";
import { NetworkService } from "../service/service.ts";

// spec/outreachPolicy.md, "Count a sent invitation at terminal expiry or after 72 hours":
// "A current message from the member's thread clears their unanswered entries, resets the
// thread counters, and updates the last engagement time." A YES PHOTOS / NO PHOTOS answer
// to the photo consent question is the member's own signed thread message, like the
// ADD PHOTOS and delete texts in the photo command engagement tests.
test.runIf(pgAvailable)("a paused member who answers the photo consent question counts as the member reply", async () => {
  const name = "photo_consent_engagement";
  const url = await migratedDb(name);
  const dir = mkdtempSync(join(tmpdir(), "photo-consent-engagement-"));
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const secret = `synthetic-photo-consent-engagement-${name}`;
  const people = ["Ari", "Blair"].map((first, i) => ({ first, e164: `+1212555091${i}` }));
  const adapter = new BlooioAdapter({ app: APPS.slop.id, from: "+12125550919", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: new LocalDiskPhotoStorage(dir), adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: "slop:nyc", matchingEnabled: false }], devMatching: [],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@slop:photo-consent-reviewer,safety@slop:photo-consent-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: "slop", from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
    if (outcome.outcome === "handled" && outcome.replyIds.length) {
      await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
        channel: input.channel, messageId, replyIds: outcome.replyIds,
        outcome: "accepted", providerMessageIds: outcome.replyIds.map(id => `sim:${id}`), historyRecorded: true,
      });
    }
    return outcome;
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const rt = service.runtimes.get("slop:nyc")!;
    const ids: string[] = [];
    for (const [index, person] of people.entries()) {
      await say(`join-${index}-hello`, person.e164, "slop");
      const joined = await say(`join-${index}`, person.e164, `${person.first}, 30`);
      if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused for ${person.first}: ${JSON.stringify(joined)}`);
      ids.push(joined.memberId);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/slop/members/${encodeURIComponent(joined.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer <redacted>", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Photo consent engagement fixture" }),
      });
    }
    await rt.identities();
    const stateOf = (memberId: string) => rt.unitOfWork(net => {
      const member = (net as unknown as { members: Map<string, { lastInbound: number; onlyWhenAsked: boolean; unanswered: number }> }).members.get(memberId)!;
      return { lastInbound: member.lastInbound, onlyWhenAsked: member.onlyWhenAsked, unanswered: member.unanswered };
    });
    // Each member asks to add photos, so the consent question is pending for both.
    for (const [index, person] of people.entries()) {
      const asked = await say(`add-photos-${index}`, person.e164, "ADD PHOTOS");
      expect(asked).toMatchObject({ outcome: "handled", replies: [PHOTO_TEXT.ask] });
    }
    // Both members are paused after two unanswered invitations.
    await rt.unitOfWork(net => {
      const members = (net as unknown as { members: Map<string, { onlyWhenAsked: boolean; unanswered: number }> }).members;
      for (const memberId of ids) {
        members.get(memberId)!.onlyWhenAsked = true;
        members.get(memberId)!.unanswered = 2;
      }
    });
    const before = await Promise.all(ids.map(stateOf));
    expect(before.map(state => state.onlyWhenAsked)).toEqual([true, true]);

    clock.advance(HOUR);
    const yes = await say("ari-yes-photos", people[0]!.e164, "YES PHOTOS");
    expect(yes).toMatchObject({ outcome: "handled", reason: "photo_consent" });
    if (yes.outcome !== "handled") throw new Error(`YES PHOTOS not handled: ${JSON.stringify(yes)}`);
    expect(yes.replies[0]).toContain("private link to add");
    const no = await say("blair-no-photos", people[1]!.e164, "NO PHOTOS");
    expect(no).toMatchObject({ outcome: "handled", reason: "photo_consent", replies: [PHOTO_TEXT.declined] });

    const after = await Promise.all(ids.map(stateOf));
    expect(after.map(state => state.onlyWhenAsked)).toEqual([false, false]);
    expect(after.map(state => state.unanswered)).toEqual([0, 0]);
    expect(after[0]!.lastInbound).toBeGreaterThan(before[0]!.lastInbound);
    expect(after[1]!.lastInbound).toBeGreaterThan(before[1]!.lastInbound);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
    rmSync(dir, { recursive: true, force: true });
  }
}, 300_000);
