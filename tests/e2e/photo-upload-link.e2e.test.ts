import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import { PHOTO_CONSENT, R2PhotoStorage } from "../../packages/platform/src/photos.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import { writeStaffHold } from "../../packages/network/service/staff-safety-holds.ts";
import { Browser, connectMcp, newPhone, pgAvailable, rpc, signIn, startStack, TURN_SECRET, webJoin, type Stack } from "./harness.ts";

const T = 120_000;


describe.skipIf(!pgAvailable)("spec/photoUploadLink.md, \"Story: Add my photos with a private one-time link\", through the signed gateway turn and the site router", () => {
  let st: Stack, sql: SQL;
  let buckets: MockServicesServer, photoStorage: R2PhotoStorage;
  beforeAll(async () => {
    buckets = await startMockServices({ port: 0, seed: 33 });
    photoStorage = new R2PhotoStorage({
      endpoint: `${buckets.url}/s3`, bucket: "e2e-photo-erasure",
      accessKeyId: "mock-access", secretAccessKey: "mock-secret",
    });
    st = await startStack({ photoStorage });
    sql = new SQL({ url: st.url, max: 2 });
  }, T);
  afterAll(async () => {
    try {
      await sql?.close();
      await st?.close();
    } finally { await buckets?.stop(true); }
  });

  const chunk = (type: string, data: Uint8Array) => { const o = new Uint8Array(12 + data.length); new DataView(o.buffer).setUint32(0, data.length); o.set(new TextEncoder().encode(type), 4); o.set(data, 8); return o; };
  const png = (tag: string, bytes = 0) => {
    const pixels = new Uint8Array(Math.max(0, bytes - 57) + `PIXELS-${tag}`.length); pixels.set(new TextEncoder().encode(`PIXELS-${tag}`));
    const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", new Uint8Array(13)), chunk("IDAT", pixels), chunk("IEND", new Uint8Array(0))];
    const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o;
  };
  let seq = 0;
  const turn = async (phone: string, text: string) => {
    const messageId = `photo-link-${++seq}`;
    const body: TurnRequest = { messageId, channel: "blooio", from: phone, to: null, text, transport: "imessage", receivedAt: st.clock.now(), app: "slop" };
    const raw = JSON.stringify(body);
    const res = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) }, body: raw }));
    expect(res.status).toBe(200);
    st.clock.advance(60_000);
    return (await res.json()) as { outcome: string; replies?: string[] };
  };
  const tokenIn = (replies: string[] = []) => /\/photos\/add#([A-Za-z0-9_-]{43})/.exec(replies.join(" "))?.[1];
  const upload = (token: string, photos: Uint8Array<ArrayBuffer>[], o: { app?: "slop" | "ntwrk"; browser?: Browser; consent?: boolean } = {}) => {
    const form = new FormData();
    for (const p of photos) form.append("photo", new Blob([p], { type: "image/png" }), "photo.png");
    return st.site(o.app ?? "slop", "/api/photos/upload", { browser: o.browser, method: "POST", body: form,
      headers: { "x-photo-upload-link": token, ...(o.consent ? { "x-photo-consent": PHOTO_CONSENT.version } : {}) } });
  };
  const personOf = async (phone: string) => (await sql`select person_id from platform.phone_identities where e164 = ${phone}`)[0]!.person_id as string;
  const photoCount = async (phone: string) => (await sql`select count(*)::int as n from platform.photos where person_id = ${await personOf(phone)}`)[0]!.n as number;
  const adultWithLink = async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "slop", phone, { age: 29 });
    expect(res.status).toBe(200);
    const ask = await turn(phone, "ADD PHOTOS");
    expect(ask.outcome).toBe("handled");
    expect(ask.replies!.join(" ")).toContain("Reply YES PHOTOS");
    expect(tokenIn(ask.replies)).toBeUndefined();
    const agreed = await turn(phone, "YES PHOTOS");
    const token = tokenIn(agreed.replies);
    expect(token).toBeDefined();
    return { phone, token: token!, browser: b };
  };

  test("LT-CORE-33 scoped leave, object erasure and review retention through the serving stack", async () => {
    const owner = await adultWithLink();
    const control = await adultWithLink();
    expect((await upload(owner.token, [png("erase-owner")])).status).toBe(200);
    expect((await upload(control.token, [png("retain-control")])).status).toBe(200);
    const person = await personOf(owner.phone), otherPerson = await personOf(control.phone);
    const joinedPeon = await webJoin(st, "peon", owner.phone, { age: 29, browser: owner.browser });
    expect(joinedPeon.res.status).toBe(200);

    const keyFor = async (personId: string) => {
      const [row] = await sql<{ storage_key: string }[]>`select storage_key from platform.photos where person_id = ${personId} and app_id = 'slop'`;
      if (!row) throw new Error("The upload did not create a photo row");
      return row.storage_key;
    };
    const ownerKey = await keyFor(person), otherKey = await keyFor(otherPerson);
    expect(await photoStorage.get(ownerKey)).toBeDefined();
    const otherBytes = await photoStorage.get(otherKey);
    expect(otherBytes).toBeDefined();

    const notify = st.svc.notify;
    if (!notify) throw new Error("The serving inbox must be available");
    for (const [app, personId] of [["peon", person], ["slop", person], ["slop", otherPerson]] as const) {
      await notify.add({
        personId, app, eventType: "reminder", subjectId: "erasure-fixture",
        urgency: "requested", summary: "Board games are this Saturday.",
      }, st.clock.now());
    }
    const inboxApps = (personId: string) => sql<{ app_id: string }[]>`
      select app_id from notify.inbox_items where person_id = ${personId} order by app_id`;
    expect(await inboxApps(person)).toEqual([{ app_id: "peon" }, { app_id: "slop" }]);

    const connect = async (app: "peon" | "slop") => {
      const grant = await connectMcp(st, app, owner.phone, { browser: owner.browser, scope: "membership:read" });
      const token: unknown = grant.token?.access_token;
      if (typeof token !== "string") throw new Error(`The ${app} grant was not issued`);
      return () => rpc(st, app, "/mcp", "tools/call", { name: "check_status", arguments: {} }, token);
    };
    const peon = await connect("peon"), slop = await connect("slop");
    expect((await peon()).res.status).toBe(200);
    expect((await slop()).res.status).toBe(200);

    const memberFor = async (app: "peon" | "slop", personId: string) => {
      const [row] = await sql<{ id: string }[]>`select id from network.members where app_id = ${app} and person_id = ${personId}`;
      if (!row) throw new Error(`There is no ${app} fixture member`);
      return row.id;
    };
    const ownerSlop = await memberFor("slop", person), otherSlop = await memberFor("slop", otherPerson);
    const ownerPeon = await memberFor("peon", person);
    const held = await st.staff("/apps/slop/safety/hold", { memberId: otherSlop, note: "Fixture safety intake" });
    expect(held.status).toBe(200);
    const judgment = (app: "peon" | "slop", id: string, memberId: string, claimedAt: Date) =>
      sql`insert into network.review_judgments
        (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, verdict, reason, prompt_version, decided_at, reviewer)
        values (${app}, ${`${app}:nyc`}, ${id}, 0, ${id}, ${id}, '{}'::jsonb, array[${memberId}]::text[], 'adult',
          'decided', 0, ${claimedAt}, ${claimedAt}, 'flag', 'weak_fit', 'fixture', ${claimedAt}, 'fixture')`;
    const recent = new Date(st.clock.now()), expired = new Date(st.clock.now() - 91 * 86_400_000);
    await judgment("slop", "erasure-expired", ownerSlop, expired);
    await judgment("slop", "erasure-protected", otherSlop, expired);
    await judgment("slop", "erasure-recent-slop", ownerSlop, recent);
    await judgment("peon", "erasure-recent-peon", ownerPeon, recent);
    const reviews = () => sql<{ opportunity_id: string }[]>`
      select opportunity_id from network.review_judgments where opportunity_id like 'erasure-%' order by opportunity_id`;
    await st.svc.reviewJudgeTick();
    expect(await reviews()).toEqual(["erasure-protected", "erasure-recent-peon", "erasure-recent-slop"].map(opportunity_id => ({ opportunity_id })));

    expect((await st.site("peon", "/api/me/delete", { browser: owner.browser, json: { scope: "app" } })).status).toBe(200);
    const left = (await peon()).res;
    expect(left.status).toBe(401);
    expect(left.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await slop()).res.status).toBe(200);
    expect(await inboxApps(person)).toEqual([{ app_id: "slop" }]);
    expect(await photoStorage.get(ownerKey)).toBeDefined();
    expect(await reviews()).toEqual([{ opportunity_id: "erasure-protected" }, { opportunity_id: "erasure-recent-slop" }]);

    expect((await st.site("slop", "/api/me/delete", { browser: owner.browser, json: { scope: "all" } })).status).toBe(200);
    const erased = (await slop()).res;
    expect(erased.status).toBe(401);
    expect(erased.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(await inboxApps(person)).toEqual([]);
    expect(await sql`select app_id from oauth.grants where person_id = ${person}`).toEqual([]);
    expect(await sql`select id from platform.photos where person_id = ${person}`).toEqual([]);
    expect(await photoStorage.get(ownerKey)).toBeUndefined();
    expect(await photoStorage.get(otherKey)).toEqual(otherBytes);
    expect(await inboxApps(otherPerson)).toEqual([{ app_id: "slop" }]);
    expect(await reviews()).toEqual([{ opportunity_id: "erasure-protected" }]);
  }, T);

  test("ADD PHOTOS, the consent, then one link stores up to four photos once; a reused link stores nothing", async () => {
    const { phone, token } = await adultWithLink();
    const ok = await upload(token, [png("a"), png("b")]);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, stored: 2, refused: [] });
    expect(await photoCount(phone)).toBe(2);
    const again = await upload(token, [png("c")]);
    expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([410, "link_unavailable"]);
    expect(await photoCount(phone)).toBe(2);
    const next = tokenIn((await turn(phone, "add photos")).replies);
    expect(next).toBeDefined();
    expect((await upload(next!, [1, 2, 3, 4, 5].map(i => png(`x${i}`)))).status).toBe(400);
    expect((await upload(next!, [png("d")])).status).toBe(200);
    expect(await photoCount(phone)).toBe(3);
  }, T);

  test("an expired link and a link used on another app store nothing; the link, not a session, names the person", async () => {
    const { phone, token } = await adultWithLink();
    st.clock.advance(15 * 60_000);
    expect((await upload(token, [png("late")])).status).toBe(410);
    const fresh = tokenIn((await turn(phone, "ADD PHOTOS")).replies)!;
    expect((await upload(fresh, [png("wrong-app")], { app: "ntwrk" })).status).toBe(410);
    expect((await upload(fresh, [png("after-wrong-app")])).status).toBe(410);
    expect(await photoCount(phone)).toBe(0);
    const other = newPhone(), b = new Browser();
    expect((await webJoin(st, "slop", other, { age: 31, browser: b })).res.status).toBe(200);
    await signIn(st, "slop", other, b);
    const mine = tokenIn((await turn(phone, "ADD PHOTOS")).replies)!;
    expect((await upload(mine, [png("bound")], { browser: b })).status).toBe(200);
    expect([await photoCount(phone), await photoCount(other)]).toEqual([1, 0]);
  }, T);

  test("a minor gets no link; an adult whose age drops or who is banned after the issue cannot use it", async () => {
    const teen = newPhone();
    expect((await webJoin(st, "slop", teen, { age: 15 })).res.status).toBe(200);
    const asked = await turn(teen, "ADD PHOTOS");
    expect(asked.outcome).toBe("handled");
    expect(tokenIn(asked.replies)).toBeUndefined();
    expect(await st.svc.photoLinks.issue(await personOf(teen), "slop", "agent")).toEqual({ ok: false, reason: "adults_only" });
    expect((await sql`select 1 from platform.photo_upload_links where person_id = ${await personOf(teen)}`).length).toBe(0);

    const younger = await adultWithLink();
    await st.svc.accounts.recordAge(younger.phone, await st.svc.people.getPerson(await personOf(younger.phone)), 16);
    expect((await upload(younger.token, [png("minor")])).status).toBe(410);
    expect(await photoCount(younger.phone)).toBe(0);

    const banned = await adultWithLink();
    await st.svc.people.ban({ id: randomUUID(), scope: "person", personId: await personOf(banned.phone), phoneHash: null, reason: "e2e", reportId: null, bannedBy: "e2e", at: st.clock.now() });
    expect((await upload(banned.token, [png("banned")])).status).toBe(410);
    expect(await photoCount(banned.phone)).toBe(0);
  }, T);

  test("without a recorded consent the upload must carry it, and then records it on the membership", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "slop", phone, { age: 27 })).res.status).toBe(200);
    const issued = await st.svc.photoLinks.issue(await personOf(phone), "slop", "agent");
    if (!issued.ok) throw new Error(JSON.stringify(issued));
    const token = /#([A-Za-z0-9_-]{43})$/.exec(issued.url)![1]!;
    expect(issued.url.startsWith("https://slop.date/photos/add#")).toBe(true);
    expect([(await upload(token, [png("no-consent")])).status, await photoCount(phone)]).toEqual([400, 0]);
    expect((await upload(token, [png("consent")], { consent: true })).status).toBe(200);
    expect(await photoCount(phone)).toBe(1);
    const m = await st.svc.people.getMembership(await personOf(phone), "slop");
    expect(m?.profile.photoConsent).toBe(PHOTO_CONSENT.version);
  }, T);
  const MiB = 1024 * 1024;
  test("a batch is bounded by 8 MiB in all, so the largest allowed batch passes the site router", async () => {
    const { phone, token } = await adultWithLink();
    expect((await upload(token, [png("e1", 3.5 * MiB), png("e2", 3.5 * MiB), png("e3", 3.5 * MiB)])).status).toBe(413);
    const over = await upload(token, [png("o1", 2.9 * MiB), png("o2", 2.9 * MiB), png("o3", 2.9 * MiB)]);
    expect([over.status, ((await over.json()) as { error: string }).error]).toEqual([413, "too_large"]);
    expect(await photoCount(phone)).toBe(0);
    const ok = await upload(token, [png("m1", 4 * MiB - 64 * 1024), png("m2", 4 * MiB - 64 * 1024)]);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await photoCount(phone)).toBe(2);
  }, T);

  test("a staff hold refuses an issue and a link issued before it; a member who left slop cannot use a link", async () => {
    const held = await adultWithLink();
    const personId = await personOf(held.phone);
    await sql.begin(tx => writeStaffHold(tx, personId, "slop", randomUUID(), st.clock.now()));
    expect((await upload(held.token, [png("held")])).status).toBe(410);
    expect(await st.svc.photoLinks.issue(personId, "slop", "agent")).toEqual({ ok: false, reason: "held" });
    expect(tokenIn((await turn(held.phone, "ADD PHOTOS")).replies)).toBeUndefined();
    expect(await photoCount(held.phone)).toBe(0);

    const left = await adultWithLink();
    expect((await turn(left.phone, "leave slop.date")).outcome).toBe("handled");
    expect((await upload(left.token, [png("left")])).status).toBe(410);
    expect(await photoCount(left.phone)).toBe(0);
    expect((await st.svc.photoLinks.issue(await personOf(left.phone), "slop", "agent")).ok).toBe(false);
  }, T);

  test("a held member is not asked for the photo consent, and a YES PHOTOS after the hold records nothing", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "slop", phone, { age: 33 })).res.status).toBe(200);
    const personId = await personOf(phone);
    expect((await turn(phone, "ADD PHOTOS")).replies!.join(" ")).toContain("Reply YES PHOTOS");
    await sql.begin(tx => writeStaffHold(tx, personId, "slop", randomUUID(), st.clock.now()));
    const yes = await turn(phone, "YES PHOTOS");
    expect(yes.replies!.join(" ")).not.toContain("Thanks");
    expect((await st.svc.people.getMembership(personId, "slop"))?.profile.photoConsent).toBeUndefined();
    expect((await turn(phone, "ADD PHOTOS")).replies!.join(" ")).not.toContain("YES PHOTOS");
    expect((await sql`select 1 from platform.photo_upload_links where person_id = ${personId}`).length).toBe(0);
  }, T);

  const banLandsDuring = async <R>(personId: string, act: () => Promise<R>): Promise<R> => {
    let result!: Promise<R>;
    await sql.begin(async tx => {
      await tx`update platform.memberships set state = 'restricted' where person_id = ${personId}::uuid and app_id = 'slop'`;
      result = act();
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query ilike '%platform.memberships%'`;
        if ((n as number) > 0) return;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error("the consent write never waited on the membership row");
    });
    return result;
  };

  test("a ban that commits during a link use is not undone by the consent write", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "slop", phone, { age: 35 })).res.status).toBe(200);
    const personId = await personOf(phone);
    const issued = await st.svc.photoLinks.issue(personId, "slop", "agent");
    if (!issued.ok) throw new Error(JSON.stringify(issued));
    const token = /#([A-Za-z0-9_-]{43})$/.exec(issued.url)![1]!;
    const res = await banLandsDuring(personId, () => upload(token, [png("ban-race")], { consent: true }));
    expect(res.status).toBe(410);
    expect((await st.svc.people.getMembership(personId, "slop"))?.state).toBe("restricted");
    expect(await photoCount(phone)).toBe(0);
  }, T);

  test("a ban that commits during YES PHOTOS is not undone by the consent write", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "slop", phone, { age: 36 })).res.status).toBe(200);
    const personId = await personOf(phone);
    expect((await turn(phone, "ADD PHOTOS")).replies!.join(" ")).toContain("Reply YES PHOTOS");
    const yes = await banLandsDuring(personId, () => turn(phone, "YES PHOTOS"));
    expect(tokenIn(yes.replies)).toBeUndefined();
    const m = await st.svc.people.getMembership(personId, "slop");
    expect([m?.state, m?.profile.photoConsent]).toEqual(["restricted", undefined]);
  }, T);

  test("\"A status check says whether a link can still upload, and does not use it\": the link page reads whether a link is open without using it, and gets the exact photo consent text", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "slop", phone, { age: 28 })).res.status).toBe(200);
    const personId = await personOf(phone);
    const issue = async () => {
      const issued = await st.svc.photoLinks.issue(personId, "slop", "agent");
      if (!issued.ok) throw new Error(JSON.stringify(issued));
      return /#([A-Za-z0-9_-]{43})$/.exec(issued.url)![1]!;
    };
    const status = async (token: string, app: "slop" | "ntwrk" = "slop") => {
      const res = await st.site(app, "/api/photos/upload", { headers: { "x-photo-upload-link": token } });
      return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
    };
    const closed = { status: 410, cache: "no-store", body: { ok: false, error: "link_unavailable" } };
    const token = await issue();
    const open = { status: 200, cache: "no-store", body: { ok: true, consentRequired: true, consent: { version: PHOTO_CONSENT.version, text: PHOTO_CONSENT.text } } };
    expect(await status(token)).toEqual(open);
    expect(await status(token)).toEqual(open);
    expect(await status(token, "ntwrk")).toEqual(closed);
    expect((await upload(token, [png("after-status")], { consent: true })).status).toBe(200);
    expect(await photoCount(phone)).toBe(1);
    expect(await status(token)).toEqual(closed);
    expect(await status("A".repeat(43))).toEqual(closed);
    expect((await status("not-a-token")).status).toBe(404);
    const next = await issue();
    expect((await status(next)).body).toMatchObject({ ok: true, consentRequired: false });
    st.clock.advance(15 * 60_000);
    expect(await status(next)).toEqual(closed);
  }, T);

  test("an unknown token is refused before the body is read", async () => {
    const res = await st.site("slop", "/api/photos/upload", { method: "POST", body: "x".repeat(1024), headers: { "content-type": "text/plain", "x-photo-upload-link": "A".repeat(43) } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([410, "link_unavailable"]);
  }, T);
});
