import { expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import { START } from "./mini.ts";

// spec/textEnrollment.md: "I want my app choice, age and pending answers to reach the correct
// app." The link notice (copy.ts linkNotice) tells a known person on a new app to "Reply SHARE"
// to reuse confirmed interests. That pending answer must still reach the app that holds the
// share offer when another app wrote to the person after the notice: the shared-line fallback
// routes by pending joins, open items and the last writer, so the SHARE dispatch resolves the
// offer across the person's apps instead of checking only the routed app.
const T = 300_000;
const FR: AppId = "friends";
const SECRET = "whsec_shared", APP_SECRET = "whsec_app";
let phoneSeq = 0;
const newPhone = () => `+1212555${String(200 + ++phoneSeq).padStart(4, "0")}`;

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  async send(e164: string) { const code = String(100000 + this.codes.size * 7919); this.codes.set(e164, code); return { code }; }
}

let evt = 0;
async function text(s: NetworkService, clock: SimClock, from: string, body: string, o: { app?: AppId } = {}) {
  const n = ++evt;
  const raw = JSON.stringify({ id: `evt_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
  const secret = o.app ? APP_SECRET : SECRET;
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}${o.app ? `/${o.app}` : ""}`, {
    method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(secret, raw, Math.floor(clock.now() / 1000)) }, body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

async function harness() {
  const url = await migratedDb("share_after_other_app");
  const sql = new SQL(url);
  const clock = new SimClock(START);
  const s = new NetworkService({
    url, clock, instance: "apps", log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc" }, { id: `${FR}:nyc` }, { id: "slop:nyc", matchingEnabled: false }],
    tokens: `admin:adm-tok,reviewer:rev-tok,reviewer@${FR}:fr-tok`, webhookSecret: SECRET, webhookSecrets: { [FR]: APP_SECRET, slop: APP_SECRET },
    network: { seed: 1 }, publicApi: { otp: new FakeOtp(), minStartMs: 0, minVerifyMs: 0 },
    adapter: () => new DryRunAdapter(() => {}),
  });
  await s.start();
  const memberOf = async (app: AppId, e164: string) =>
    (await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string } | undefined;
  const outbound = async (member: string) => (await sql`select body from network.messages where member_id = ${member} and direction = 'outbound' order by ts, id`) as { body: string }[];
  const grants = async () => (await sql`select from_app, to_app, fields from platform.share_grants order by from_app, to_app`) as { from_app: string; to_app: string; fields: string[] }[];
  // A known person joins slop and gets the link notice: a share offer pending for slop.
  const joinWithLinkNotice = async () => {
    const p = newPhone();
    expect(await text(s, clock, p, "Sam 29", { app: FR })).toBe("joined");
    expect(await text(s, clock, p, "slop")).toBe("join_asked");
    expect(await text(s, clock, p, "Kit 29")).toBe("joined");
    const sl = (await memberOf("slop", p))!;
    expect((await outbound(sl.id)).map(x => x.body)).toContain(copyFor(brandOf(APPS.slop)).linkNotice);
    return { p, sl };
  };
  const close = async () => { await s.close().catch(() => {}); await sql.close(); await dropDb(url); };
  return { s, clock, memberOf, outbound, grants, joinWithLinkNotice, close };
}

test.skipIf(!pgAvailable)("SHARE right after the link notice stores the grant", async () => {
  const h = await harness();
  try {
    const { p, sl } = await h.joinWithLinkNotice();
    expect(await text(h.s, h.clock, p, "SHARE")).toBe("handled");
    expect(await h.grants()).toEqual([{ from_app: FR, to_app: "slop", fields: ["interests"] }]);
    expect((await h.outbound(sl.id)).map(x => x.body)).toContain(copyFor(brandOf(APPS.slop)).shareDone);
  } finally { await h.close(); }
}, T);

test.skipIf(!pgAvailable)("an oops-headed SHARE answer stores the grant and an oops-headed UNSHARE takes it back", async () => {
  const h = await harness();
  try {
    const { p, sl } = await h.joinWithLinkNotice();
    expect(await text(h.s, h.clock, p, "oops, SHARE")).toBe("handled");
    expect(await h.grants()).toEqual([{ from_app: FR, to_app: "slop", fields: ["interests"] }]);
    expect((await h.outbound(sl.id)).map(x => x.body)).toContain(copyFor(brandOf(APPS.slop)).shareDone);
    expect(await text(h.s, h.clock, p, "oops, UNSHARE")).toBe("handled");
    expect((await h.outbound(sl.id)).map(x => x.body)).toContain(copyFor(brandOf(APPS.slop)).unshareDone);
  } finally { await h.close(); }
}, T);

test.skipIf(!pgAvailable)("SHARE after the other app writes again still stores the grant", async () => {
  const h = await harness();
  try {
    const { p, sl } = await h.joinWithLinkNotice();
    // The other app writes again after the notice (HELP on its own line), so the shared-line
    // fallback would route the next answer there. The notice said "Reply SHARE": the answer
    // must still reach the pending share offer.
    expect(await text(h.s, h.clock, p, "HELP", { app: FR })).toBe("handled");
    expect(await text(h.s, h.clock, p, "SHARE")).toBe("handled");
    expect(await h.grants()).toEqual([{ from_app: FR, to_app: "slop", fields: ["interests"] }]);
    expect((await h.outbound(sl.id)).map(x => x.body)).toContain(copyFor(brandOf(APPS.slop)).shareDone);
  } finally { await h.close(); }
}, T);

test.skipIf(!pgAvailable)("SHARE on another app's dedicated line does not consume a pending share offer", async () => {
  const h = await harness();
  try {
    const { p, sl } = await h.joinWithLinkNotice();
    expect(await text(h.s, h.clock, p, "SHARE", { app: FR })).toBe("handled");
    expect(await h.grants()).toEqual([]);
    expect((await h.outbound(sl.id)).map(x => x.body)).not.toContain(copyFor(brandOf(APPS.slop)).shareDone);
  } finally { await h.close(); }
}, T);

test.skipIf(!pgAvailable)("SHARE with no pending offer stores no grant", async () => {
  const h = await harness();
  try {
    const p = newPhone();
    expect(await text(h.s, h.clock, p, "Sam 29", { app: FR })).toBe("joined");
    const fr = (await h.memberOf(FR, p))!;
    expect(await text(h.s, h.clock, p, "SHARE")).toBe("handled");
    expect(await h.grants()).toEqual([]);
    expect((await h.outbound(fr.id)).map(x => x.body)).not.toContain(copyFor(brandOf(APPS[FR])).shareDone);
  } finally { await h.close(); }
}, T);
