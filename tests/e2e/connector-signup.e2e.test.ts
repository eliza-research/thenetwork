// spec/agentPhoneHandoff.md, "Story: Confirm my own phone during signup"
// spec/agentSignup.md, "Story: Join through my agent and confirm my own phone"
// spec/mcpSignupDraft.md, "Story: Prepare an editable Join form after authorization"
// spec/mcpSignupDraft.md, "Story: Drop the draft when I can no longer use it"
// spec/memberAge.md, "Story: Join at the eligible age"
// spec/baseProfileShare.md, "Story: Reuse my approved basics in a second app"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { UNDER_MIN_AGE_DECLINE } from "../../packages/core/src/policy.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import type { DomainId } from "../../packages/core/src/types.ts";
import type { AppId } from "../../packages/platform/src/apps.ts";
import { pkceS256 } from "../../packages/mcp/src/util.ts";
import { newMemberInvitation, storeMemberInvitation } from "../../packages/platform/src/invite-links.ts";
import { Browser, connectMcp, newPhone, pgAvailable, rpc, signIn, startStack, toolData, TURN_SECRET, VERIFIER, webJoin, type Stack } from "./harness.ts";

const T = 180_000;

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const DOMAINS: Record<AppId, string> = { ntwrk: "ntwrk.party", love: "slop.date", career: "peon.biz", friendship: "friends.help" };

let st: Stack;
let sql: SQL;

const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

async function authorize(app: AppId, b: Browser) {
  const reg = await st.site(app, "/oauth/register", { json: { client_name: "E2E Assistant", redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" } });
  expect(reg.status).toBe(201);
  const client = (await reg.json()) as { client_id: string };
  const resource = `${st.sites[app].origin}/mcp`;
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CLAUDE, code_challenge: pkceS256(VERIFIER), code_challenge_method: "S256", state: "e2e", resource });
  const page = await st.site(app, `/oauth/authorize?${q}`, { browser: b });
  const html = await page.text();
  const rid = hidden(html, "rid");
  if (!rid) throw new Error(`no request on ${app}: ${page.status}`);
  return { client: client.client_id, resource, rid, html, status: page.status };
}

async function confirmPhone(app: AppId, b: Browser, rid: string, phone: string) {
  st.clock.advance(31_000);
  const sent = await st.site(app, "/oauth/authorize/phone", { browser: b, form: { rid, phone } });
  expect(sent.status).toBe(200);
  const res = await st.site(app, "/oauth/authorize/code", { browser: b, form: { rid, code: st.otp.last(phone) ?? "000000" } });
  return { res, html: await res.text() };
}

async function finishSignup(app: AppId, b: Browser, rid: string, fields: Record<string, string>, domains?: readonly DomainId[]) {
  const opened = await st.site(app, "/oauth/authorize/signup", { browser: b, form: { rid, decision: "open" } });
  const html = await opened.text();
  expect(opened.status, html.slice(0, 300)).toBe(200);
  const form = new URLSearchParams({
    rid, decision: "join", signupView: hidden(html, "signupView")!, consentVersion: hidden(html, "consentVersion")!, smsConsent: "yes", ...fields,
  });
  if (domains) {
    form.set("domainsPresent", "1");
    for (const domain of domains) form.append("domains", domain);
  }
  const res = await st.site(app, "/oauth/authorize/signup", { browser: b, form });
  return { res, html: await res.text(), form: html };
}

async function allow(app: AppId, b: Browser, c: { client: string; resource: string; rid: string }, html: string) {
  const approval = hidden(html, "signupApproval");
  const done = await st.site(app, "/oauth/authorize/consent", { browser: b, form: { rid: c.rid, decision: "approve", ...(approval ? { signupApproval: approval } : {}) } });
  expect(done.status).toBe(303);
  const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
  const tok = await st.site(app, "/oauth/token", { form: { grant_type: "authorization_code", code, redirect_uri: CLAUDE, client_id: c.client, code_verifier: VERIFIER, resource: c.resource } });
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { access_token: string }).access_token;
}

const status = async (app: AppId, token: string) => toolData(await rpc(st, app, "/mcp", "tools/call", { name: "check_status", arguments: {} }, token));
const memberships = async (phone: string) =>
  ((await sql`select ms.app_id from platform.memberships ms join platform.phone_identities ph on ph.person_id = ms.person_id where ph.e164 = ${phone} order by ms.app_id`) as { app_id: string }[]).map(r => r.app_id);
const personOf = async (phone: string) => (await st.svc.publicApi.accounts.personFor(phone))?.id;
const banPhone = (phone: string) => st.svc.people.ban({
  id: crypto.randomUUID(), scope: "phone", personId: null, phoneHash: st.svc.publicApi.accounts.phoneHash(phone),
  reason: "owned fixture", reportId: null, bannedBy: "fixture", at: st.clock.now(),
});
const adult = { firstName: "Ari", birthdate: "1997-01-15", homeCity: "nyc" };
const DEV_PLATFORM_HASH_KEY = "dev-only-platform-hash-key";
const memberIdOf = async (phone: string, app: AppId) => ((await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
  where m.app_id = ${app} and ph.e164 = ${phone}`)[0] as { id: string } | undefined)?.id;
const draftRows = async (phone: string, app: AppId) => Number(((await sql`select count(*)::int as n from oauth.signup_drafts
  where phone_key = ${st.svc.publicApi.accounts.phoneHash(phone)} and app_id = ${app}`)[0] as { n: number }).n);

async function saveDraft(app: AppId, phone: string, b: Browser) {
  const c = await authorize(app, b);
  const verified = await confirmPhone(app, b, c.rid, phone);
  const token = await allow(app, b, c, verified.html);
  const saved = toolData(await rpc(st, app, "/mcp", "tools/call", { name: "prepare_signup", arguments: { firstName: "Ari", homeCity: "sf" } }, token));
  expect(saved).toMatchObject({ prepared: true, app, next_step: expect.stringContaining("Finish signup") });
  expect(await draftRows(phone, app)).toBe(1);
  const finishSignupUrl: unknown = saved.finish_signup_url;
  if (typeof finishSignupUrl !== "string") throw new Error("prepare_signup did not return a Finish signup link");
  return { token, finishSignupUrl };
}

describe.skipIf(!pgAvailable)("connector Finish signup through HTTP", () => {
  beforeAll(async () => {
    st = await startStack();
    sql = new SQL({ url: st.url, max: 2 });
  }, T);
  afterAll(async () => {
    await sql?.close();
    await st?.close();
  }, T);

  test("verified pre-signup erasure removes the saved connector draft and grant", async () => {
    // spec/accountPrivacy.md, "Erasure follows the authorized person across a number change"
    const phone = newPhone(), otherPhone = newPhone();
    const b = new Browser();
    const { finishSignupUrl } = await saveDraft("friendship", phone, b);
    await saveDraft("friendship", otherPhone, new Browser());

    const key = st.svc.publicApi.accounts.phoneHash(phone);
    const grants = () => sql`select app_id, person_id from oauth.grants where phone_key = ${key} order by app_id`;
    expect(await personOf(phone)).toBeUndefined();
    expect(await grants()).toEqual([{ app_id: "friendship", person_id: null }]);
    expect(await draftRows(phone, "friendship")).toBe(1);

    const draftConnection = await authorize("friendship", b);
    const draftToken = await allow("friendship", b, draftConnection, draftConnection.html);
    const approvalBrowser = new Browser();
    await signIn(st, "career", phone, approvalBrowser);
    const pending = await authorize("career", approvalBrowser);
    expect(pending.html).toContain('action="/oauth/authorize/consent"');
    const finishLink = new URL(finishSignupUrl);
    const finishId = finishLink.searchParams.get("t");
    expect(await sql`select step, person_id from oauth.auth_requests where id = ${finishId}`).toEqual([{ step: "phone", person_id: null }]);

    const incoming = new Browser();
    const waitingForCode = await authorize("love", incoming);
    st.clock.advance(31_000);
    const codeRequested = await st.site("love", "/oauth/authorize/phone", { browser: incoming, form: { rid: waitingForCode.rid, phone } });
    expect(codeRequested.status).toBe(200);
    expect(await sql`select step, person_id from oauth.auth_requests where id = ${waitingForCode.rid}`).toEqual([{ step: "code", person_id: null }]);

    const reader = new SQL({ url: st.url, max: 3 });
    let markLocked!: () => void, releaseLock!: () => void;
    const locked = new Promise<void>(resolve => { markLocked = resolve; });
    const released = new Promise<void>(resolve => { releaseLock = resolve; });
    const gate = reader.begin(async tx => {
      await tx`select id from oauth.auth_requests where id = ${pending.rid} for update`;
      await tx`select id from oauth.grants where client_id = ${draftConnection.client} for update`;
      markLocked();
      await released;
    });
    const waitsForRow = async (query: string) => {
      const [result] = await reader<{ waiting: boolean }[]>`select exists (
        select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
          and wait_event_type = 'Lock' and query like ${query}
      ) as waiting`;
      expect(result?.waiting).toBe(true);
    };
    let approval!: Promise<Response>, deletion!: Promise<Response>, draft!: ReturnType<typeof rpc>;
    try {
      await Promise.race([locked, gate]);
      approval = st.site("career", "/oauth/authorize/consent", { browser: approvalBrowser, form: { rid: pending.rid, decision: "approve" } });
      await vi.waitFor(() => waitsForRow("select * from oauth.auth_requests%for update"), { timeout: 5_000 });
      draft = rpc(st, "friendship", "/mcp", "tools/call", { name: "prepare_signup", arguments: { firstName: "Kai", homeCity: "sf" } }, draftToken);
      await vi.waitFor(() => waitsForRow("%select app_id, phone_key, expires_at, revoked_at, scopes, signup_draft_prepared from oauth.grants%for update"), { timeout: 5_000 });
      deletion = st.site("friendship", "/api/me/delete", { browser: b, json: { scope: "all" } });
      await vi.waitFor(() => waitsForRow("delete from oauth.auth_requests r%"), { timeout: 5_000 });
    } finally {
      releaseLock();
      await Promise.allSettled([gate, approval, deletion, draft]);
      await reader.close();
    }
    expect((await approval).status).toBe(303);
    const concurrentDraft = toolData(await draft);
    expect(concurrentDraft).toMatchObject({ prepared: true });
    const erase = await deletion;
    const result = {
      status: erase.status,
      body: await erase.json(),
      remainingGrants: (await grants()).length,
      remainingDrafts: await draftRows(phone, "friendship"),
      unrelatedDrafts: await draftRows(otherPhone, "friendship"),
    };
    expect(result).toEqual({ status: 200, body: { ok: true }, remainingGrants: 0, remainingDrafts: 0, unrelatedDrafts: 1 });
    expect(await sql`select id from oauth.auth_requests where id in (${pending.rid}, ${finishId}, ${waitingForCode.rid})`).toEqual([]);
    expect(await sql`select kind from oauth.audit where client_id = ${pending.client} and kind in ('code_issued', 'consent_granted') order by kind`)
      .toEqual([{ kind: "code_issued" }, { kind: "consent_granted" }]);
    const concurrentLink = concurrentDraft.finish_signup_url;
    if (typeof concurrentLink !== "string") throw new Error("the admitted draft did not return a Finish signup link");
    for (const link of [finishLink, new URL(concurrentLink)]) {
      expect((await st.site("friendship", link.pathname + link.search, { browser: b })).status).toBe(400);
    }

    st.clock.advance(60 * 60_000);
    const later = new Browser();
    await saveDraft("friendship", phone, later);
    const next = await authorize("friendship", later);
    expect((await finishSignup("friendship", later, next.rid, adult)).res.status).toBe(200);
    expect(await personOf(phone)).toBeTypeOf("string");
    expect(await draftRows(phone, "friendship")).toBe(0);
  }, T);

  test("LT-MCP-14 app leave keeps other grants and a draft until the verified owner erases the account", async () => {
    const phone = newPhone(), other = newPhone();
    const career = await webJoin(st, "career", phone, { age: 30 });
    const love = await webJoin(st, "love", phone, { age: 30, browser: career.b });
    expect([career.res.status, love.res.status]).toEqual([200, 200]);
    const person = await personOf(phone);
    if (!person) throw new Error("Missing synthetic account");
    const connect = async (app: AppId) => {
      const connected = await connectMcp(st, app, phone, { browser: career.b });
      const token: unknown = connected.token?.access_token;
      if (typeof token !== "string") throw new Error(`Missing synthetic ${app} grant`);
      return token;
    };
    const careerGrants = [await connect("career"), await connect("career")];
    const loveGrant = await connect("love");
    const draftBrowser = new Browser();
    const { token: draftGrant } = await saveDraft("friendship", phone, draftBrowser);
    const { token: otherGrant } = await saveDraft("friendship", other, new Browser());
    const pending = await authorize("friendship", draftBrowser);
    expect(pending.status).toBe(200);
    expect(pending.html).toContain('action="/oauth/authorize/consent"');
    const pendingOwners = () => sql`select person_id from oauth.auth_requests where id = ${pending.rid}`;
    const grants = () => sql`select app_id from oauth.grants where person_id = ${person} order by app_id`;
    const check = (app: AppId, token: string) => rpc(st, app, "/mcp", "tools/call", { name: "check_status", arguments: {} }, token);
    const revoked = async (app: AppId, token: string) => {
      const response = await check(app, token);
      expect(response.res.status).toBe(401);
      expect(response.res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    };
    expect(await pendingOwners()).toEqual([{ person_id: person }]);
    expect(await grants()).toEqual(["career", "career", "friendship", "love"].map(app_id => ({ app_id })));
    for (const token of careerGrants) expect(toolData(await check("career", token))).toMatchObject({ status: "active" });
    expect(toolData(await check("love", loveGrant))).toMatchObject({ status: "active" });
    expect(toolData(await check("friendship", draftGrant))).toMatchObject({ status: "not_joined" });
    expect(await memberships(phone)).toEqual(["career", "love"]);

    const leave = await st.site("career", "/api/me/delete", { browser: career.b, json: { scope: "app" } });
    expect(leave.status).toBe(200);
    expect(await grants()).toEqual([{ app_id: "friendship" }, { app_id: "love" }]);
    for (const token of careerGrants) await revoked("career", token);
    expect(toolData(await check("love", loveGrant))).toMatchObject({ status: "active" });
    expect(toolData(await check("friendship", draftGrant))).toMatchObject({ status: "not_joined" });
    expect(await pendingOwners()).toEqual([{ person_id: person }]);
    expect(await draftRows(phone, "friendship")).toBe(1);

    const erase = await st.site("love", "/api/me/delete", { browser: love.b, json: { scope: "all" } });
    expect(erase.status).toBe(200);
    expect(await grants()).toEqual([]);
    expect(await pendingOwners()).toEqual([]);
    expect(await draftRows(phone, "friendship")).toBe(0);
    expect(await memberships(phone)).toEqual([]);
    await revoked("love", loveGrant);
    await revoked("friendship", draftGrant);
    expect(await draftRows(other, "friendship")).toBe(1);
    expect(toolData(await check("friendship", otherGrant))).toMatchObject({ status: "not_joined" });
  }, T);

  for (const app of ["love", "friendship"] as const) {
    test(`${app}: an adult joins an open app, allows access, and check_status shows the new membership`, async () => {
      const phone = newPhone(), b = new Browser();
      const c = await authorize(app, b);
      const verified = await confirmPhone(app, b, c.rid, phone);
      expect(verified.html).toContain('action="/oauth/authorize/signup"');
      const joined = await finishSignup(app, b, c.rid, adult);
      expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
      expect(await memberships(phone)).toEqual([app]);
      const token = await allow(app, b, c, joined.html);
      expect(await status(app, token)).toMatchObject({ app, status: expect.stringMatching(/^(active|onboarding)$/) });
    }, T);
  }

  test("ntwrk is invite-only: no invitation stores nothing; a staff invitation lets the same person join", async () => {
    const phone = newPhone(), b = new Browser();
    const c = await authorize("ntwrk", b);
    await confirmPhone("ntwrk", b, c.rid, phone);
    const refused = await finishSignup("ntwrk", b, c.rid, adult);
    expect(refused.res.status).toBe(400);
    expect(refused.html).toContain("Enter a valid invitation for this app.");
    const forged = await finishSignup("ntwrk", b, c.rid, { ...adult, invitation: "A".repeat(43) });
    expect(forged.res.status).toBe(400);
    expect(await personOf(phone)).toBeUndefined();
    expect(await memberships(phone)).toEqual([]);

    expect((await st.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
    const invited = await authorize("ntwrk", b);
    expect(invited.html).not.toContain('action="/oauth/authorize/signup"');
    expect(invited.html).toContain('action="/oauth/authorize/phone"');
    const reverified = await confirmPhone("ntwrk", b, invited.rid, phone);
    expect(reverified.html).toContain('action="/oauth/authorize/signup"');
    const joined = await finishSignup("ntwrk", b, invited.rid, adult, ["friendship", "career"]);
    expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
    const owner = await personOf(phone);
    expect(owner).toEqual(expect.any(String));
    expect((await st.svc.accounts.memberDomains(owner!, phone)).enabledDomains.sort()).toEqual(["career", "friendship"]);
    const token = await allow("ntwrk", b, invited, joined.html);
    expect(await status("ntwrk", token)).toMatchObject({ app: "ntwrk", status: expect.stringMatching(/^(active|onboarding)$/) });
  }, T);

  test("ntwrk: a member's invitation link typed at Finish signup joins; an unknown link is refused with nothing stored", async () => {
    const inviterPhone = newPhone();
    expect((await st.staff("/apps/ntwrk/invite", { phone: inviterPhone })).status).toBe(200);
    expect((await webJoin(st, "ntwrk", inviterPhone, { age: 34, firstName: "Ari", homeCity: "nyc" })).res.status).toBe(200);
    const inviter = await memberIdOf(inviterPhone, "ntwrk");
    expect(inviter).toEqual(expect.any(String));
    const issued = newMemberInvitation(DEV_PLATFORM_HASH_KEY, "ntwrk");
    await storeMemberInvitation(sql, "ntwrk", { tokenHash: issued.tokenHash, inviterMemberId: inviter! }, "friend", st.clock.now());
    const unknown = newMemberInvitation(DEV_PLATFORM_HASH_KEY, "ntwrk");

    const phone = newPhone(), b = new Browser();
    const c = await authorize("ntwrk", b);
    expect((await confirmPhone("ntwrk", b, c.rid, phone)).html).toContain('action="/oauth/authorize/signup"');
    const refused = await finishSignup("ntwrk", b, c.rid, { ...adult, firstName: "Maya", invitation: `https://ntwrk.party/SKILL.md#invite=${unknown.token}` });
    expect(refused.res.status).toBe(400);
    expect(refused.html).toContain("Enter a current invitation for this app.");
    expect(await personOf(phone)).toBeUndefined();
    expect(await memberships(phone)).toEqual([]);
    expect(await sql`select step from oauth.auth_requests where id = ${c.rid}`).toEqual([{ step: "consent" }]);
    expect(await sql`select redeemed_at from platform.member_invitations where token_hash = ${issued.tokenHash}`).toEqual([{ redeemed_at: null }]);

    const joined = await finishSignup("ntwrk", b, c.rid, { ...adult, firstName: "Maya", invitation: `https://ntwrk.party/SKILL.md#invite=${issued.token}` });
    expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
    expect(await memberships(phone)).toEqual(["ntwrk"]);
    const invitee = await memberIdOf(phone, "ntwrk");
    expect(await sql`select redeemed_member_id from platform.member_invitations where token_hash = ${issued.tokenHash}`).toEqual([{ redeemed_member_id: invitee }]);
    expect(await sql`select invited_by from network.members where app_id = 'ntwrk' and id = ${invitee!}`).toEqual([{ invited_by: inviter }]);
    const token = await allow("ntwrk", b, c, joined.html);
    expect(await status("ntwrk", token)).toMatchObject({ app: "ntwrk", status: expect.stringMatching(/^(active|onboarding)$/) });
  }, T);

  test("a Finish signup posted with an outdated text message terms version is refused with nothing stored", async () => {
    const phone = newPhone(), b = new Browser();
    const c = await authorize("love", b);
    expect((await confirmPhone("love", b, c.rid, phone)).html).toContain('action="/oauth/authorize/signup"');
    const stale = await finishSignup("love", b, c.rid, { ...adult, consentVersion: "outdated-terms-version" });
    expect(stale.res.status).toBe(400);
    expect(stale.html).toContain("Review and accept the current text message terms to continue.");
    expect(await personOf(phone)).toBeUndefined();
    expect(await memberships(phone)).toEqual([]);
    expect(await sql`select step from oauth.auth_requests where id = ${c.rid}`).toEqual([{ step: "consent" }]);
    const current = await finishSignup("love", b, c.rid, adult);
    expect(current.res.status, current.html.slice(0, 300)).toBe(200);
    expect(await memberships(phone)).toEqual(["love"]);
  }, T);

  test("a verified teen joins without adult matches; an under-13 birthday retains only a numeric floor", async () => {
    const teen = newPhone(), tb = new Browser();
    const t = await authorize("friendship", tb);
    await confirmPhone("friendship", tb, t.rid, teen);
    const joined = await finishSignup("friendship", tb, t.rid, { ...adult, firstName: "Kai", birthdate: "2011-01-15" });
    expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
    const [member] = await sql<{ id: string; recorded_age: number | null; effective_age: number; birth_date: number }[]>`
      select m.id, m.age as recorded_age, a.age as effective_age, p.birth_date from network.members m
      join platform.phone_identities ph on ph.person_id = m.person_id
      join platform.people p on p.id = m.person_id
      join platform.matching_ages a on a.app_id = m.app_id and a.member_id = m.id
      where m.app_id = 'friendship' and ph.e164 = ${teen}`;
    if (!member) throw new Error("The verified signup created no Friendship member");
    expect(member).toMatchObject({ recorded_age: null, effective_age: 15, birth_date: 20110115 });
    expect(joined.html).not.toMatch(/2011-01-15|20110115/);
    const rt = [...st.svc.runtimes.values()].find(r => r.app.id === "friendship")!;
    expect(rt.net.member(member.id as never).minor).toBe(true);

    const adults: string[] = [];
    for (const [i, firstName] of ["Ana", "Ben", "Cy", "Di"].entries()) {
      const p = newPhone();
      adults.push(p);
      expect((await webJoin(st, "friendship", p, { age: 25 + i, firstName, interests: ["climbing", "board games"] })).res.status).toBe(200);
    }
    for (const p of [...adults, teen]) {
      await st.text(p, "I want to find people to go climbing with this weekend, and to play board games.");
      await st.text(p, "Weekends mostly, I'm around Williamsburg.");
      await st.text(p, "Small groups are great.");
    }
    for (const p of [...adults, teen]) await st.text(p, "Find me someone to go bouldering with in Brooklyn this Saturday afternoon");
    for (const p of [...adults, teen]) {
      const [row] = await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = 'friendship' and ph.e164 = ${p}`;
      for (const check of ["age", "liveness"]) expect((await st.staff(`/apps/friendship/members/${(row as { id: string }).id}/verify`, { check, result: "pass", note: "e2e staff check" })).status).toBe(200);
    }
    expect((await st.staff("/apps/friendship/matching", { on: true })).status).toBe(200);
    for (let day = 0; day < 3; day++) {
      for (const r of st.svc.runtimes.values()) await r.tick();
      st.clock.advance(86_400_000);
    }
    const opportunities = await sql<{ parts: string[] }[]>`select array_agg(p.member_id) as parts from network.opportunities o
      join network.participations p on p.app_id = o.app_id and p.opportunity_id = o.id where o.app_id = 'friendship' group by o.id`;
    expect(opportunities.length).toBeGreaterThan(0);
    for (const o of opportunities) expect(o.parts).not.toContain(member.id);
    expect((await sql`select 1 from network.participations where member_id = ${member.id}`).length).toBe(0);

    const child = newPhone(), cb = new Browser();
    const c = await authorize("friendship", cb);
    await confirmPhone("friendship", cb, c.rid, child);
    const declined = await finishSignup("friendship", cb, c.rid, { ...adult, firstName: "Mo", birthdate: "2014-01-15" });
    expect(declined.res.status).toBe(400);
    expect(declined.html).toContain("You can’t join this app with the birthday entered.");
    const reopened = await st.site("friendship", "/oauth/authorize/signup", { browser: cb, form: { rid: c.rid, decision: "open" } });
    expect(reopened.status).toBe(400);
    expect(await reopened.text()).toContain("This page has expired");
    const retry = await authorize("friendship", cb);
    expect(retry.html).toContain('action="/oauth/authorize/phone"');
    expect((await confirmPhone("friendship", cb, retry.rid, child)).html).toContain('action="/oauth/authorize/signup"');
    const older = await finishSignup("friendship", cb, retry.rid, { ...adult, firstName: "Mo", birthdate: "2001-01-15" });
    expect(older.res.status).toBe(400);
    expect(older.html).toContain("You can’t join this app with the birthday entered.");
    expect(await personOf(child)).toBeUndefined();
    expect(await memberships(child)).toEqual([]);
    expect(await st.svc.people.ageFloorRecord(st.svc.accounts.phoneHash(child))).toMatchObject({ age: 12 });
  }, T);

  test("a banned number gets no code; a ban after the code ends the signup with nothing stored", async () => {
    const before = newPhone(), b1 = new Browser();
    await banPhone(before);
    const c1 = await authorize("friendship", b1);
    const sentBefore = st.otp.sent.length;
    const verified = await confirmPhone("friendship", b1, c1.rid, before);
    expect(st.otp.sent.length).toBe(sentBefore);
    expect(verified.html).not.toContain('action="/oauth/authorize/signup"');
    expect(await memberships(before)).toEqual([]);

    const after = newPhone(), b2 = new Browser();
    const c2 = await authorize("love", b2);
    expect((await confirmPhone("love", b2, c2.rid, after)).html).toContain('action="/oauth/authorize/signup"');
    await banPhone(after);
    const opened = await st.site("love", "/oauth/authorize/signup", { browser: b2, form: { rid: c2.rid, decision: "open" } });
    expect(opened.status).toBe(400);
    expect(await personOf(after)).toBeUndefined();
    expect(await memberships(after)).toEqual([]);
  }, T);

  test("a held number cannot reach consent or signup", async () => {
    const phone = newPhone();
    expect((await webJoin(st, "career", phone, { age: 30 })).res.status).toBe(200);
    await st.svc.people.setPhoneHold(phone, "recycled_number", st.clock.now());
    const b = new Browser();
    const c = await authorize("friendship", b);
    const verified = await confirmPhone("friendship", b, c.rid, phone);
    expect(verified.res.status).toBe(403);
    expect(verified.html).toContain("We need to check this number");
    expect(await memberships(phone)).toEqual(["career"]);
  }, T);

  test("a person who allowed access without joining follows check_status back to Finish signup, then joins a second app", async () => {
    const phone = newPhone(), b = new Browser();
    const first = await authorize("friendship", b);
    const verified = await confirmPhone("friendship", b, first.rid, phone);
    const skipped = await allow("friendship", b, first, verified.html);
    const notJoined = await status("friendship", skipped);
    expect(notJoined).toMatchObject({ app: "friendship", status: "not_joined" });
    expect(notJoined.finish_signup_url).toMatch(/\/oauth\/finish-signup\?t=[A-Za-z0-9_-]{22}$/);
    expect(notJoined.next_step).toContain(notJoined.finish_signup_url);
    expect(notJoined.next_step).toContain("Finish signup");
    expect(notJoined.next_step).toContain("no need to reconnect");

    const again = await authorize("friendship", b);
    expect(again.html).toContain('action="/oauth/authorize/signup"');
    const joined = await finishSignup("friendship", b, again.rid, adult);
    expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
    const token = await allow("friendship", b, again, joined.html);
    expect(await status("friendship", token)).toMatchObject({ app: "friendship", status: expect.stringMatching(/^(active|onboarding)$/) });
    expect((await rpc(st, "friendship", "/mcp", "tools/call", { name: "check_status", arguments: {} }, skipped)).res.status).toBe(401);

    const person = await personOf(phone);
    const love = await authorize("love", b);
    expect((await confirmPhone("love", b, love.rid, phone)).html).toContain('action="/oauth/authorize/signup"');
    const second = await finishSignup("love", b, love.rid, adult);
    expect(second.res.status, second.html.slice(0, 300)).toBe(200);
    expect(await personOf(phone)).toBe(person);
    expect(await memberships(phone)).toEqual(["friendship", "love"]);
  }, T);

  test("spec/agentPhoneHandoff.md: an enrolled request whose stored handoff is refused, missing or not waiting for the grant gets no grant", async () => {
    const refusedHandoff = { phase: "HandoffRefused", approvedDraft: true, verifiedEnrollment: false, matchingGrant: false };
    const readyHandoff = { phase: "ReadyForSignupProfile", approvedDraft: true, verifiedEnrollment: true, matchingGrant: true };
    for (const stored of [refusedHandoff, readyHandoff, null]) {
      const phone = newPhone(), b = new Browser();
      const c = await authorize("friendship", b);
      await confirmPhone("friendship", b, c.rid, phone);
      const joined = await finishSignup("friendship", b, c.rid, adult);
      expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
      expect(await sql`select step, handoff->>'phase' as phase from oauth.auth_requests where id = ${c.rid}`).toEqual([{ step: "enrolled", phase: "AwaitingSignupGrant" }]);
      await sql`update oauth.auth_requests set handoff = ${stored}::jsonb where id = ${c.rid}`;
      const refused = await st.site("friendship", "/oauth/authorize/consent", { browser: b, form: { rid: c.rid, decision: "approve", signupApproval: hidden(joined.html, "signupApproval")! } });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain("This page has expired");
      const person = await personOf(phone);
      expect(person).toEqual(expect.any(String));
      expect(await sql`select id from oauth.grants where person_id = ${person!}`).toEqual([]);
    }
  }, T);

  test("spec/agentPhoneHandoff.md: a stored handoff that does not parse is a server error and gets no grant", async () => {
    const phone = newPhone(), b = new Browser();
    const c = await authorize("friendship", b);
    await confirmPhone("friendship", b, c.rid, phone);
    const joined = await finishSignup("friendship", b, c.rid, adult);
    expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
    await sql`update oauth.auth_requests set handoff = ${{ phase: "ReadyForSignupProfile", approvedDraft: true, verifiedEnrollment: true, matchingGrant: false }}::jsonb where id = ${c.rid}`;
    const failed = await st.site("friendship", "/oauth/authorize/consent", { browser: b, form: { rid: c.rid, decision: "approve", signupApproval: hidden(joined.html, "signupApproval")! } });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "server_error" });
    const person = await personOf(phone);
    expect(person).toEqual(expect.any(String));
    expect(await sql`select id from oauth.grants where person_id = ${person!}`).toEqual([]);
  }, T);

  describe("spec/mcpSignupDraft.md, \"The signup result settles the draft\"", () => {
    test("an app-bound Finish signup link prefills once and keeps the same MCP grant", async () => {
      const app = "friendship";
      const phone = newPhone(), browser = new Browser();
      const { token, finishSignupUrl } = await saveDraft(app, phone, browser);
      expect(await status(app, token)).toMatchObject({ app, status: "not_joined" });
      const finish = new URL(finishSignupUrl);
      expect(finish.origin).toBe(st.sites[app].origin);
      expect(finish.pathname).toBe("/oauth/finish-signup");
      const path = `${finish.pathname}${finish.search}`;
      const opened = await st.site(app, path, { browser });
      expect(opened.status).toBe(200);
      const form = await opened.text();
      expect(form).toContain('value="Ari"');
      expect(form).toContain('value="sf"');
      expect(await draftRows(phone, app)).toBe(0);
      const rid = hidden(form, "rid");
      const signupView = hidden(form, "signupView");
      const consentVersion = hidden(form, "consentVersion");
      if (!rid || !signupView || !consentVersion) throw new Error("Finish signup did not render a complete form");
      const joined = await st.site(app, "/oauth/authorize/signup", {
        browser,
        form: { ...adult, homeCity: "sf", rid, signupView, consentVersion, decision: "join", smsConsent: "yes" },
      });
      expect(joined.status).toBe(200);
      expect(await memberships(phone)).toEqual([app]);
      expect(await status(app, token)).toMatchObject({ app, status: expect.stringMatching(/^(active|onboarding)$/) });
      const submitted = await rpc(st, app, "/mcp", "tools/call", {
        name: "submit_profile", arguments: { about: "I like board games and long walks." },
      }, token);
      expect(submitted.res.status).toBe(200);
      expect(toolData(submitted)).toMatchObject({ app, submitted: true });
      expect((await st.site(app, path, { browser })).status).toBe(400);
    }, T);

    test("an adult's draft stays readable at Finish signup and is deleted when they join with corrected details", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      const again = await authorize("friendship", b);
      const opened = await st.site("friendship", "/oauth/authorize/signup", { browser: b, form: { rid: again.rid, decision: "open" } });
      expect(opened.status).toBe(200);
      expect(await draftRows(phone, "friendship")).toBe(1);
      const joined = await finishSignup("friendship", b, again.rid, { ...adult, firstName: "Rae" });
      expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
      expect(await draftRows(phone, "friendship")).toBe(0);
      const member = (await sql`select ms.first_name from platform.memberships ms join platform.phone_identities ph on ph.person_id = ms.person_id where ph.e164 = ${phone} and ms.app_id = 'friendship'`)[0] as { first_name: string };
      expect(member.first_name).toBe("Rae");
    }, T);

    test("a 15-year-old's draft is used when they join and the runtime keeps their minor status", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      const again = await authorize("friendship", b);
      const joined = await finishSignup("friendship", b, again.rid, { ...adult, firstName: "Kai", birthdate: "2011-01-15" });
      expect(joined.res.status, joined.html.slice(0, 300)).toBe(200);
      expect(await draftRows(phone, "friendship")).toBe(0);
      const member = (await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id where m.app_id = 'friendship' and ph.e164 = ${phone}`)[0] as { id: string };
      const rt = [...st.svc.runtimes.values()].find(r => r.app.id === "friendship")!;
      expect(rt.net.member(member.id as never).minor).toBe(true);
    }, T);

    test("an under-13 age at Finish signup declines the join and deletes the draft", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      const again = await authorize("friendship", b);
      const declined = await finishSignup("friendship", b, again.rid, { ...adult, birthdate: "2014-01-15" });
      expect(declined.res.status).toBe(400);
      expect(declined.html).toContain("You can’t join this app with the birthday entered.");
      expect(await draftRows(phone, "friendship")).toBe(0);
      expect(await personOf(phone)).toBeUndefined();
      const floor = await st.svc.people.ageFloorRecord(st.svc.accounts.phoneHash(phone));
      expect(floor).toMatchObject({ age: 12, firstExact: false });
      expect(Object.values(floor?.readings ?? {})).not.toContain(20140115);
    }, T);

    test("a ban after the draft deletes it when Finish signup opens", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      const again = await authorize("friendship", b);
      await banPhone(phone);
      const opened = await st.site("friendship", "/oauth/authorize/signup", { browser: b, form: { rid: again.rid, decision: "open" } });
      expect(opened.status).toBe(400);
      expect(await draftRows(phone, "friendship")).toBe(0);
    }, T);

    test("a staff ban of a member deletes the number's draft in another app at once", async () => {
      const phone = newPhone();
      const career = await webJoin(st, "career", phone, { age: 30 });
      expect(career.res.status).toBe(200);
      const connected = await connectMcp(st, "career", phone, { browser: career.b });
      const careerToken: unknown = connected.token?.access_token;
      if (typeof careerToken !== "string") throw new Error("Missing synthetic Career grant");
      const { token: draftToken } = await saveDraft("friendship", phone, new Browser());
      const check = (app: AppId, token: string) => rpc(st, app, "/mcp", "tools/call", { name: "check_status", arguments: {} }, token);
      expect(toolData(await check("career", careerToken))).toMatchObject({ status: "active" });
      expect(toolData(await check("friendship", draftToken))).toMatchObject({ status: "not_joined" });
      const member = await memberIdOf(phone, "career");
      expect(member).toEqual(expect.any(String));
      const banned = await st.staff("/apps/career/safety/ban", { memberId: member!, by: "phone", note: "confirmed by staff" });
      expect(await banned.json()).toEqual({ ok: true });
      expect(await draftRows(phone, "friendship")).toBe(0);
      for (const [app, token] of [["career", careerToken], ["friendship", draftToken]] as const) {
        const after = await check(app, token);
        expect(after.res.status).toBe(401);
        expect(after.res.headers.get("www-authenticate")).toContain('error="invalid_token"');
      }
    }, T);

    test("another person's signup and a signup in a second app leave the draft alone", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      const other = newPhone(), ob = new Browser();
      const oc = await authorize("friendship", ob);
      await confirmPhone("friendship", ob, oc.rid, other);
      expect((await finishSignup("friendship", ob, oc.rid, { ...adult, firstName: "Bo" })).res.status).toBe(200);
      expect(await draftRows(phone, "friendship")).toBe(1);
      const love = await authorize("love", b);
      expect((await confirmPhone("love", b, love.rid, phone)).html).toContain('action="/oauth/authorize/signup"');
      expect((await finishSignup("love", b, love.rid, adult)).res.status).toBe(200);
      expect(await draftRows(phone, "friendship")).toBe(1);
    }, T);

    test("a draft past its ten minutes is deleted", async () => {
      const phone = newPhone(), b = new Browser();
      await saveDraft("friendship", phone, b);
      st.clock.advance(11 * 60_000);
      const again = await authorize("friendship", b);
      expect(again.html).toContain('action="/oauth/authorize/signup"');
      expect(await draftRows(phone, "friendship")).toBe(0);
    }, T);
  });

  describe("spec/mcpSignupDraft.md, \"A recorded age that the app does not allow deletes the draft at once\"", () => {
    test("a signed under-13 answer erases drafts and the floor refuses both signed and verified older retries", async () => {
      const child = newPhone();
      await saveDraft("friendship", child, new Browser());
      await saveDraft("ntwrk", child, new Browser());
      const phoneHash = st.svc.accounts.phoneHash(child);
      const noProfile = async () => {
        expect(await sql`select 1 from platform.people where phone_hash = ${phoneHash}`).toEqual([]);
        expect(await memberships(child)).toEqual([]);
        expect(await sql`select 1 from oauth.signup_drafts where phone_key = ${phoneHash}`).toEqual([]);
        expect(await sql`select 1 from platform.pending_texts where phone_hash = ${phoneHash}`).toEqual([]);
        expect(await sql`select lowest_age, birth_first_exact from platform.age_floor where phone_hash = ${phoneHash}`)
          .toEqual([{ lowest_age: 11, birth_first_exact: false }]);
        expect(await sql`select 1 from platform.outbound where to_address = ${child}`).toEqual([]);
      };
      const turn = async (messageId: string, text: string) => {
        st.clock.advance(60_000);
        const input: TurnRequest = { messageId, text, channel: "blooio", transport: "imessage", from: child, to: null, receivedAt: st.clock.now() };
        const body = JSON.stringify(input);
        const headers = await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(st.clock.now() / 1000) });
        const response = await fetch(new URL(TURN_PATH, st.backendOrigin), { method: "POST", headers: { ...headers, "content-type": "application/json" }, body });
        expect(response.status).toBe(200);
        return response.json();
      };

      expect(await turn("minimum-age-first-answer", "I'm 11")).toMatchObject({
        outcome: "handled", reason: "under_age", app: "ntwrk", memberId: null, accountEligible: false,
        delivery: "collected", replyKind: "compliance", replies: [UNDER_MIN_AGE_DECLINE],
      });
      await noProfile();
      expect(await turn("minimum-age-older-answer", "Actually I'm 25")).toMatchObject({
        outcome: "handled", reason: "under_age", memberId: null, accountEligible: false,
      });
      await noProfile();

      const browser = new Browser();
      const retry = await authorize("friendship", browser);
      await confirmPhone("friendship", browser, retry.rid, child);
      const declined = await finishSignup("friendship", browser, retry.rid, adult);
      expect(declined.res.status).toBe(400);
      expect(declined.html).toContain("You can’t join this app with the birthday entered.");
      await noProfile();
    }, T);

    test("an under-13 age texted to the line after the draft deletes the draft at once; an adult age keeps it", async () => {
      const child = newPhone();
      await saveDraft("friendship", child, new Browser());
      expect(await st.text(child, "Mo, 12. My home is unknown.")).toBe("under_age");
      expect((await st.svc.people.ageFloorRecord(st.svc.publicApi.accounts.phoneHash(child)))?.age).toBe(12);
      expect(await draftRows(child, "friendship")).toBe(0);

      const grown = newPhone();
      await saveDraft("friendship", grown, new Browser());
      expect(await st.text(grown, "Mo, 30")).toBe("joined");
      expect((await st.svc.people.ageFloorRecord(st.svc.publicApi.accounts.phoneHash(grown)))?.age).toBe(30);
      expect(await draftRows(grown, "friendship")).toBe(1);
    }, T);

    test("an under-13 age from a web join in another app deletes the draft at once; an adult web join keeps it", async () => {
      const child = newPhone();
      await saveDraft("friendship", child, new Browser());
      const refused = await webJoin(st, "career", child, { age: 12, firstName: "Mo" });
      expect(refused.res.status).toBe(400);
      expect(refused.body.error).toBe("under_age");
      expect((await st.svc.people.ageFloorRecord(st.svc.publicApi.accounts.phoneHash(child)))?.age).toBe(12);
      expect(await draftRows(child, "friendship")).toBe(0);

      const grown = newPhone();
      await saveDraft("friendship", grown, new Browser());
      expect((await webJoin(st, "career", grown, { age: 30, firstName: "Mo" })).res.status).toBe(200);
      expect(await draftRows(grown, "friendship")).toBe(1);
    }, T);
  });

  test("every link that any tool returns, on every app and surface, is a served route", async () => {
    const checked = new Set<string>();
    const pending: string[] = [];
    const collect = (value: unknown) => {
      const text = JSON.stringify(value ?? null);
      for (const m of text.matchAll(/(?:https?:\/\/|mailto:)[^\s"'<>)\\]+/g)) {
        const link = m[0].replace(/[.,;:]+$/, "");
        if (!checked.has(link)) { checked.add(link); pending.push(link); }
      }
    };
    const verifyPending = async () => {
      for (const link of pending.splice(0)) {
        if (link.startsWith("mailto:")) { expect(link).toBe("mailto:help@ntwrk.party"); continue; }
        const url = new URL(link);
        const app = (Object.keys(DOMAINS) as AppId[]).find(id => DOMAINS[id] === url.host || new URL(st.sites[id].origin).host === url.host);
        if (!app) { expect(url.host, link).toBe("ntwrk.party"); continue; }
        let res = await st.site(app, url.pathname + url.search);
        for (let hops = 0; hops < 3 && res.status >= 300 && res.status < 400; hops++) {
          const next = new URL(res.headers.get("location")!, st.sites[app].origin);
          res = await st.site(app, next.pathname + next.search);
        }
        expect(res.status, link).toBe(200);
      }
    };
    for (const app of Object.keys(DOMAINS) as AppId[]) {
      st.clock.advance(3_600_000);
      for (const path of ["/mcp", "/mcp/openai"] as const) {
        const listed = await rpc(st, app, path, "tools/list");
        if (listed.res.status === 404) continue;
        const tools = (listed.body!.result.tools as { name: string; description: string }[]);
        collect(tools.map(t => t.description));
        const ids = ((toolData(await rpc(st, app, path, "tools/call", { name: "app_info", arguments: {} })) as { apps: { id: string }[] }).apps).map(a => a.id);
        collect(toolData(await rpc(st, app, path, "tools/call", { name: "app_info", arguments: {} })));
        for (const id of ids) {
          collect(toolData(await rpc(st, app, path, "tools/call", { name: "app_info", arguments: { app: id } })));
          collect(toolData(await rpc(st, app, path, "tools/call", { name: "start_signup", arguments: { app: id } })));
        }
        await verifyPending();
        for (const state of ["not_joined", "active", "stopped", "on_hold"] as const) {
          if (state !== "not_joined" && app === "ntwrk") continue;
          const phone = newPhone();
          if (state !== "not_joined") expect((await webJoin(st, app, phone, { age: 30 })).res.status).toBe(200);
          const c = await connectMcp(st, app, phone, { path, redirect: CLAUDE });
          const token = c.token?.access_token as string;
          expect(token).toBeTruthy();
          if (state === "stopped") await st.text(phone, "STOP");
          if (state === "on_hold") {
            const person = (await st.svc.publicApi.accounts.personFor(phone))!;
            const membership = (await st.svc.people.getMembership(person.id, app))!;
            await st.svc.people.putMembership({ ...membership, review: "recycled_number" });
          }
          const current = toolData(await rpc(st, app, path, "tools/call", { name: "check_status", arguments: {} }, token)) as { status: string; next_step: string };
          if (state === "active") expect(current.status).toMatch(/^(active|onboarding)$/);
          else expect(current.status).toBe(state);
          expect(current.next_step.length).toBeGreaterThan(0);
          for (const name of tools.map(t => t.name).filter(n => n !== "app_info" && n !== "start_signup")) {
            const args = name === "submit_profile" ? { about: "I like long walks and board games." } : {};
            collect(toolData(await rpc(st, app, path, "tools/call", { name, arguments: args }, token)));
          }
          await verifyPending();
        }
      }
    }
    expect(checked.size).toBeGreaterThan(0);
  }, T * 2);
});
