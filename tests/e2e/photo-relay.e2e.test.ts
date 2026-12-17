import { publicAppId } from "../../packages/core/src/types.ts";
// spec/photoPolicy.md, "Story: Let love use my photos for private matching"
// spec/photoRelayReview.md, "Story: Let an automatic check clear each photo of my offer"
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { fakeBucket } from "../../deploy/backup/test-fixture.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import { R2PhotoStorage } from "../../packages/platform/src/photos.ts";
import type { NetworkState } from "../../packages/network/src/network.ts";
import { Browser, newPhone, pgAvailable, SAFETY_TOKEN, startStack, TURN_SECRET, webJoin, type Stack } from "./harness.ts";

const T = 180_000;
const DAY = 86_400_000;
const MINUTE = 60_000;
const metadataMarker = "synthetic-photo-metadata";

function photoPng(pixel: number, withExif: boolean): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Uint8Array) => {
    const bytes = new Uint8Array(12 + data.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    bytes.set(Buffer.from(type), 4);
    bytes.set(data, 8);
    view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));
    return bytes;
  };
  const description = Buffer.from(`${metadataMarker}\0`);
  const exif = new Uint8Array(26 + description.length);
  exif.set([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0]);
  const tiff = new DataView(exif.buffer);
  tiff.setUint16(10, 0x010e, true);
  tiff.setUint16(12, 2, true);
  tiff.setUint32(14, description.length, true);
  tiff.setUint32(18, 26, true);
  exif.set(description, 26);
  return new Uint8Array(Buffer.concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0)),
    ...(withExif ? [chunk("eXIf", exif)] : []),
    chunk("IDAT", deflateSync(Uint8Array.of(0, pixel, 0, 0, 255))),
    chunk("IEND", new Uint8Array()),
  ]));
}

describe.skipIf(!pgAvailable)("photo relay (sender names a photo, receiver says yes, automatic check, staff exception, bound-browser view)", () => {
  let st: Stack, sql: SQL;
  let bucket: Awaited<ReturnType<typeof fakeBucket>>;
  const ratings: Buffer[][] = [];
  beforeAll(async () => {
    bucket = await fakeBucket("photo-acceptance");
    const { BACKUP_R2_ENDPOINT: endpoint, BACKUP_R2_BUCKET: name, BACKUP_R2_ACCESS_KEY_ID: accessKeyId, BACKUP_R2_SECRET_ACCESS_KEY: secretAccessKey } = bucket.env;
    st = await startStack({
      photoStorage: new R2PhotoStorage({ endpoint, bucket: name, accessKeyId, secretAccessKey }),
      photoRater: {
        id: "fixture",
        async rate(_subject, photos) {
          ratings.push(photos.flatMap(photo => photo.bytes ? [Buffer.from(photo.bytes)] : []));
          return { face: 0.45, body: 0.45, overall: 0.45, confidence: 1, model: "fixture" };
        },
      },
    });
    sql = new SQL({ url: st.url, max: 2 });
  }, T);
  afterAll(async () => {
    try { await sql?.close(); await st?.close(); }
    finally { await bucket?.stop(); }
  });
  let seq = 0;
  const turn = async (phone: string, text: string) => {
    const messageId = `photo-relay-${++seq}`;
    const body: TurnRequest = { messageId, channel: "blooio", from: phone, to: null, text, transport: "imessage", receivedAt: st.clock.now(), app: publicAppId("love") };
    const raw = JSON.stringify(body);
    const res = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) }, body: raw }));
    expect(res.status).toBe(200);
    st.clock.advance(MINUTE);
    const out = (await res.json()) as { outcome: string; replies?: string[] };
    return { ...out, reply: (out.replies ?? []).join(" ") };
  };
  const page = (purpose: "check" | "mine" | "view", path: "open" | "image" | "answer", json: unknown, browser: Browser) =>
    st.site("love", `/api/photos/page/${path}`, { browser, json, headers: { "x-photo-page-purpose": purpose } });
  const member = async (phone: string) => {
    const [row] = await sql`select p.person_id, m.member_id from platform.phone_identities p join platform.memberships m on m.person_id = p.person_id and m.app_id = 'love' where p.e164 = ${phone}`;
    return { personId: row!.person_id as string, memberId: row!.member_id as string };
  };

  test("LT-SITE-11 the Love photo pages use private cleaned objects through upload, consent, bound view and removal", async () => {
    const ari = newPhone(), maya = newPhone();
    expect((await webJoin(st, "love", ari, { age: 29, firstName: "Ari" })).res.status).toBe(200);
    expect((await webJoin(st, "love", maya, { age: 30, firstName: "Maya" })).res.status).toBe(200);
    const sender = await member(ari), receiver = await member(maya);
    const threadId = "e2e-photo-pair";
    await st.svc.runtimeFor("love")!.unitOfWork(n => {
      const s = n.exportState(), now = st.clock.now(), ids = [sender.memberId, receiver.memberId];
      s.opps = s.opps.filter(op => op.id !== threadId);
      s.opps.push({ id: threadId, origin: "engine", kind: "intro", category: "romance", objective: "drinks", detail: "drinks", participants: ids, alternates: [], primed: [], status: ids.map(id => [id, "yes"]), explanations: {}, stage: "scheduled", deadline: now + 30 * DAY, createdAt: now, score: .8, generator: "fixture", components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 }, exploration: false, review: { queuedAt: now, deadline: now + 30 * DAY, decision: "approve", reviewer: "fixture" }, sameDay: false, contacted: ids, reminded: [], feedbackFrom: [], tags: [], replacements: 0 } as NetworkState["opps"][number]);
      n.importState(s);
    });
    for (const path of ["/photos/add", "/photos/mine", "/photos/check", "/photos/view"]) {
      const shell = await st.site("love", path);
      expect(shell.status).toBe(200);
      expect(shell.headers.get("content-security-policy")).toContain("img-src 'self' data: blob:");
      await shell.body?.cancel();
    }
    expect((await turn(ari, "ADD PHOTOS")).reply).toContain("YES PHOTOS");
    const issuedAt = st.clock.now();
    const tokenIn = (reply: string) => /\/photos\/add#([A-Za-z0-9_-]{43})/.exec(reply)?.[1];
    const firstUploadToken = tokenIn((await turn(ari, "YES PHOTOS")).reply);
    if (!firstUploadToken) throw new Error("The consenting uploader did not receive a link.");
    const upload = (token: string) => {
      const form = new FormData();
      for (const pixel of [1, 2]) form.append("photo", new Blob([photoPng(pixel, true)], { type: "image/png" }), "fixture.png");
      return st.site("love", "/api/photos/upload", { method: "POST", body: form, headers: { "x-photo-upload-link": token } });
    };
    st.clock.advance(issuedAt + 15 * MINUTE - st.clock.now());
    expect((await upload(firstUploadToken)).status).toBe(410);
    expect(bucket.objects.size).toBe(0);
    const freshUploadToken = tokenIn((await turn(ari, "ADD PHOTOS")).reply);
    if (!freshUploadToken) throw new Error("The uploader did not receive a fresh link.");
    const uploaded = await upload(freshUploadToken);
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    expect(await uploaded.json()).toEqual({ ok: true, stored: 2, refused: [] });
    expect((await upload(freshUploadToken)).status).toBe(410);
    const cleaned = [Buffer.from(photoPng(1, false)), Buffer.from(photoPng(2, false))];
    expect([...bucket.objects.values()].map(bytes => Buffer.from(bytes))).toEqual(cleaned);
    expect(ratings.at(-1)).toEqual(cleaned);
    for (const key of bucket.objects.keys()) {
      const unsigned = await fetch(`${bucket.env.BACKUP_R2_ENDPOINT}/${bucket.env.BACKUP_R2_BUCKET}/${key}`);
      expect(unsigned.status).toBe(403);
      await unsigned.body?.cancel();
    }

    expect((await turn(ari, "call photo 1 beach")).reply).toContain('now "beach"');
    const mineToken = /\/photos\/mine#([A-Za-z0-9_-]{43})/.exec((await turn(ari, "MY PHOTOS")).reply)?.[1];
    expect(mineToken).toBeDefined();
    const minePhone = new Browser();
    const mine = await page("mine", "open", { token: mineToken }, minePhone);
    expect(mine.status).toBe(200);
    const holdings = await mine.json();
    expect(holdings).toMatchObject({ purpose: "mine", photos: [{ n: 1, label: "beach" }, { n: 2, label: null }] });
    expect(JSON.stringify(holdings)).not.toMatch(/ph_|http|sha256|score|storageKey/);
    expect(Buffer.from(await (await page("mine", "image", { token: mineToken, n: 1 }, minePhone)).arrayBuffer())).toEqual(cleaned[0]);

    const proposed = await turn(ari, "send Maya the beach one");
    expect(proposed.outcome).toBe("handled");
    expect(proposed.reply).toContain("Send Maya photo 1");
    const checkToken = /\/photos\/check#([A-Za-z0-9_-]{43})/.exec(proposed.reply)?.[1];
    expect(checkToken).toBeDefined();
    const senderPhone = new Browser();
    const check = await page("check", "open", { token: checkToken }, senderPhone);
    expect(check.status, await check.clone().text()).toBe(200);
    expect(check.headers.get("cache-control")).toContain("no-store");
    expect(check.headers.get("referrer-policy")).toBe("no-referrer");
    const checked = await check.json() as { purpose: string; toFirstName: string; photos: { n: number }[]; proposed: number[] };
    expect(checked).toMatchObject({ purpose: "check", toFirstName: "Maya", proposed: [1] });
    expect(checked.photos).toMatchObject([{ n: 1, label: "beach" }, { n: 2, label: null }]);
    expect(JSON.stringify(checked)).not.toMatch(/ph_|http|sha256|score|storageKey/);
    const own = await page("check", "image", { token: checkToken, n: 1 }, senderPhone);
    expect([own.status, own.headers.get("content-type")]).toEqual([200, "image/png"]);
    expect(own.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await own.arrayBuffer())).toEqual(cleaned[0]);
    expect((await page("check", "open", { token: checkToken }, new Browser())).status).toBe(403);

    expect((await turn(ari, "YES")).reply).toBe("Okay. I'll ask Maya if they want it. An automatic check screens it first. I'll tell you if it doesn't go.");
    const [offer] = await sql`select id, phase from platform.photo_offers where sender_person_id = ${sender.personId}::uuid`;
    expect(offer!.phase).toBe("asking");
    expect((await turn(maya, "yes")).reply).toBe("Okay. I'll text you a private link after the check.");
    const states = async () => (await sql`select id, state, screen_attempts from platform.photo_relay_items where offer_id = ${offer!.id}`)
      .map((r: Record<string, unknown>) => [r.state, r.screen_attempts]);
    expect(await states()).toEqual([["screening", 1]]);
    for (const wait of [60_000, 300_000, 900_000, 3_600_000]) {
      expect((await sql`select phase from platform.photo_offers where id = ${offer!.id}`)[0]!.phase).toBe("reviewing");
      st.clock.advance(wait);
      await st.svc.tick();
    }
    expect(await states()).toEqual([["pending", 5]]);
    const pending = await sql`select id, state from platform.photo_relay_items where offer_id = ${offer!.id}`;
    const itemId = pending[0]!.id as string;
    const preview = await st.svc.fetch(new Request(`http://127.0.0.1/relay/${itemId}/photo?app=love`, { headers: { authorization: `Bearer ${SAFETY_TOKEN}` } }));
    expect([preview.status, preview.headers.get("content-type"), preview.headers.get("cache-control")]).toEqual([200, "image/png", "no-store"]);
    await preview.arrayBuffer();
    const reviewToken = preview.headers.get("x-network-photo-review-token");
    expect(reviewToken).toMatch(/^\d+\.[a-f0-9]{64}$/);
    const release = await st.svc.fetch(new Request(`http://127.0.0.1/relay/${itemId}/release?app=love`, { method: "POST",
      headers: { authorization: `Bearer ${SAFETY_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ note: "Photo checked for consent and safety", photoReviewToken: reviewToken }) }));
    expect(release.status, await release.clone().text()).toBe(200);
    expect((await sql`select state from platform.photo_relay_items where id = ${itemId}`)[0]!.state).toBe("approved");
    expect((await sql`select phase from platform.photo_offers where id = ${offer!.id}`)[0]!.phase).toBe("ready");
    const [ready] = await sql`select body from network.messages where app_id = 'love' and member_id = ${receiver.memberId} and id = ${`photo-ready:${offer!.id}`}`;
    const viewToken = /\/photos\/view#([A-Za-z0-9_-]{43})/.exec(String(ready?.body))?.[1];
    expect(viewToken).toBeDefined();

    const receiverPhone = new Browser();
    const view = await page("view", "open", { token: viewToken }, receiverPhone);
    expect(view.status, await view.clone().text()).toBe(200);
    const [deviceCookie, ...attributes] = (view.headers.get("set-cookie") ?? "").split("; ");
    expect(deviceCookie).toMatch(/^__Host-photo-page=[A-Za-z0-9_-]{43}$/);
    expect(attributes).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=34560000"]));
    expect(await view.json()).toEqual({ ok: true, purpose: "view", fromFirstName: "Ari", count: 1 });
    const seen = await page("view", "image", { token: viewToken, n: 1 }, receiverPhone);
    expect([seen.status, seen.headers.get("content-type"), seen.headers.get("content-security-policy")]).toEqual([200, "image/png", "default-src 'none'"]);
    expect(Buffer.from(await seen.arrayBuffer())).toEqual(cleaned[0]);
    expect((await sql`select phase from platform.photo_offers where id = ${offer!.id}`)[0]!.phase).toBe("ready");
    const otherPhone = await page("view", "open", { token: viewToken }, new Browser());
    expect([otherPhone.status, ((await otherPhone.json()) as { error: string }).error]).toEqual([403, "other_device"]);
    st.clock.advance(2 * DAY);
    await st.svc.tick();
    const later = await page("view", "open", { token: viewToken }, receiverPhone);
    expect(later.status, await later.clone().text()).toBe(200);
    expect(await later.json()).toMatchObject({ purpose: "view", count: 1 });
    const [sameDeviceCookie, ...refreshedAttributes] = (later.headers.get("set-cookie") ?? "").split("; ");
    expect(sameDeviceCookie).toBe(deviceCookie);
    expect(refreshedAttributes).toContain("Max-Age=34560000");
    expect((await page("view", "image", { token: viewToken, n: 1 }, receiverPhone)).status).toBe(200);

    const renewal = await turn(maya, "PHOTO LINK");
    const freshToken = /\/photos\/view#([A-Za-z0-9_-]{43})/.exec(renewal.reply)?.[1];
    expect(freshToken).toBeDefined();
    expect(freshToken).not.toBe(viewToken);
    const replaced = await page("view", "open", { token: viewToken }, receiverPhone);
    expect(replaced.status).toBe(404);
    expect(await replaced.json()).toMatchObject({ error: "link_unavailable" });
    const newReceiverPhone = new Browser();
    expect((await page("view", "open", { token: freshToken }, newReceiverPhone)).status).toBe(200);
    expect((await page("view", "open", { token: freshToken }, receiverPhone)).status).toBe(403);
    const renewedImage = await page("view", "image", { token: freshToken, n: 1 }, newReceiverPhone);
    expect(renewedImage.status).toBe(200);
    expect(Buffer.from(await renewedImage.arrayBuffer())).toEqual(cleaned[0]);

    const heardOf = async () => { const m = (await st.svc.runtimeFor("love")!.readState(n => n.exportState())).members.find(x => x.id === receiver.memberId)!; return { lastInbound: m.lastInbound, msgsIn: m.msgsIn, replies: m.replies, unsolStreak: m.unsolStreak, outbound: m.outbound }; };
    const heardBefore = await heardOf();
    const reported = await page("view", "answer", { token: freshToken, answer: "report" }, newReceiverPhone);
    expect(reported.status).toBe(200);
    expect(await reported.json()).toEqual({ ok: true, state: "reported" });
    expect((await sql`select phase from platform.photo_offers where id = ${offer!.id}`)[0]!.phase).toBe("reported");
    expect((await page("view", "image", { token: freshToken, n: 1 }, newReceiverPhone)).status).toBe(410);
    const rt = st.svc.runtimeFor("love")!;
    expect((await rt.readState(n => n.relayLiveMatches(sender.memberId as never))).map(l => l.match.id)).not.toContain(threadId);
    const state = await rt.readState(n => n.exportState());
    expect(state.reports?.some(r => r.kind === "harassment" && r.reporterId === receiver.memberId && r.subjectId === sender.memberId && r.opportunityId === threadId)).toBe(true);
    const [told] = await sql`select body from network.messages where app_id = 'love' and member_id = ${receiver.memberId} and id = ${`photo-report:${offer!.id}`}`;
    expect(told?.body).toBe("Thanks for telling me. I closed the photo, and the safety team will look at it.");
    expect(await heardOf()).toEqual({ ...heardBefore, outbound: (heardBefore.outbound ?? 0) + 1 });
    expect((await turn(ari, "DELETE PHOTOS")).outcome).toBe("handled");
    expect(bucket.objects.size).toBe(0);
    expect(await sql`select id from platform.photos where person_id = ${sender.personId}::uuid and app_id = 'love'`).toEqual([]);
  }, T);
});
