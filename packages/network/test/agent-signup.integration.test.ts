import { expect, test, vi } from "vitest";
import { publicAppId, HOUR, SimClock } from "@thenetwork/core";
import { earliestDayKeyOf, latestDayKeyOf } from "../../core/src/birth-date.ts";
import { groupAgeAllowed, teenReady } from "../../core/src/generated/friendIntroAge.ts";
import { canBeMatched } from "../../core/src/policy.ts";
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { PgOAuthStore } from "../../mcp/src/pg-store.ts";
import { call, CHALLENGE, register, setup, tokenRequest, VERIFIER } from "../../mcp/test/harness.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PHOTO_CONSENT, type PhotoStorage } from "../../platform/src/photos.ts";
import { createServiceMcp } from "../service/serve.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const domain = "friends.help";
const origin = `https://${domain}`;
const phone = "+12125550163";
const clientReturn = "https://client.example/callback";
const signupTurnSecret = "synthetic-signup-age-lifecycle-turn-secret";

function hiddenField(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (!value) throw new Error(`Missing ${name} in the browser form`);
  return value;
}

function finishSignupComesFirst(html: string): boolean {
  const decisions = [...html.matchAll(/<button\b[^>]*>/g)].map(m => m[0])
    .filter(tag => /\sname="decision"/.test(tag)).map(tag => /\svalue="([^"]*)"/.exec(tag)?.[1]);
  const open = decisions.indexOf("open"), approve = decisions.indexOf("approve");
  return open >= 0 && approve >= 0 && open < approve;
}

test.skipIf(!pgAvailable)("a new member joins in the OAuth browser and submits the approved profile once through MCP", async () => {
  const url = await testDb();
  const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
  const harness = setup();
  const service = new NetworkService({
    url, clock, instance: "agent-signup-handoff-test", log: () => {}, photoStorage: null, notify: false,
    env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: false }],
    publicApi: { minStartMs: 0, minVerifyMs: 0, otp: harness.provider },
  });
  const intake = vi.spyOn(service, "submitProfile");
  try {
    await service.start();
    const connector = await createServiceMcp(service, { databaseUrl: url, migrate: false, log: () => {}, env: { PLATFORM_ENV: "dev" } });
    if (!connector || !(connector.store instanceof PgOAuthStore)) throw new Error("Expected the database-backed connector");
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req, socket) {
      return await connector.fetch(req, socket) ?? service.publicFetch(req, socket);
    } });
    try {
      const env = { ...harness, fetch: async (req: Request) => {
        const target = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", target.host);
        return fetchWithHost(new URL(target.pathname + target.search, server.url), {
          headers, method: req.method, redirect: "manual", ...(req.body ? { body: await req.arrayBuffer() } : {}),
        });
      } };
      const registration = await register(env, domain);
      expect(registration.res.status).toBe(201);
      const clientId = registration.body.client_id;
      const params = new URLSearchParams({
        response_type: "code", client_id: clientId, redirect_uri: clientReturn, state: "signup-handoff",
        code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "membership:read profile:write",
      });

      // The browser owns both cookies and the delivered phone code. The OAuth client uses its own HTTP requests below.
      const cookies = new Map<string, string>();
      async function browser(path: string, fields?: Record<string, string>) {
        const header = [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
        const response = await env.fetch(new Request(`${origin}${path}`, {
          headers: { cookie: header, ...(fields ? { origin, "content-type": "application/x-www-form-urlencoded" } : {}) },
          ...(fields ? { method: "POST", body: new URLSearchParams(fields) } : {}),
        }));
        for (const value of response.headers.getSetCookie()) {
          const pair = value.split(";")[0]!;
          const at = pair.indexOf("=");
          const name = pair.slice(0, at), token = pair.slice(at + 1);
          if (token) cookies.set(name, token);
          else cookies.delete(name);
        }
        return response;
      }

      const initial = await browser(`/oauth/authorize?${params}`);
      expect(initial.status).toBe(200);
      const rid = hiddenField(await initial.text(), "rid");
      expect((await browser("/oauth/authorize/phone", { rid, phone })).status).toBe(200);
      const phoneCode = harness.provider.last(phone);
      if (!phoneCode) throw new Error("No phone code sent to the fixture provider");
      const verified = await browser("/oauth/authorize/code", { rid, code: phoneCode });
      expect(verified.status).toBe(200);
      const verifiedPage = await verified.text();
      expect(verifiedPage).toContain('action="/oauth/authorize/signup"');
      expect(finishSignupComesFirst(verifiedPage)).toBe(true);
      expect(await service.accounts.personFor(phone)).toBeUndefined();

      const signup = await browser("/oauth/authorize/signup", { rid, decision: "open" });
      const form = await signup.text();
      expect(signup.status).toBe(200);
      const joined = await browser("/oauth/authorize/signup", {
        rid, decision: "join", signupView: hiddenField(form, "signupView"),
        consentVersion: hiddenField(form, "consentVersion"),
        firstName: "Ari", birthdate: "1997-01-15", homeCity: "nyc", smsConsent: "yes",
      });
      expect(joined.status).toBe(200);
      const approvalForm = await joined.text();
      expect(approvalForm).toContain('action="/oauth/authorize/consent"');
      expect(approvalForm).toContain("Save your profile, prepare signup details, and pause or turn back on what this app finds for you");
      expect(approvalForm).toContain("Signup confirmed.");
      expect(approvalForm).not.toContain('action="/oauth/authorize/signup"');
      const person = await service.accounts.personFor(phone);
      if (!person) throw new Error("No owner recorded after verified signup");
      const membership = await service.people.getMembership(person.id, "friendship");
      expect(membership).toMatchObject({ firstName: "Ari", state: expect.stringMatching(/^(active|onboarding)$/) });
      expect(await connector.store.sql`select id from oauth.grants where client_id=${clientId}`).toEqual([]);
      expect(intake).not.toHaveBeenCalled();

      const previousConsent = await browser("/oauth/authorize/consent", { rid, decision: "approve" });
      expect(await previousConsent.text()).toContain("This page has expired");
      expect(await connector.store.sql`select id from oauth.grants where client_id=${clientId}`).toEqual([]);

      const allowed = await browser("/oauth/authorize/consent", {
        rid, decision: "approve", signupApproval: hiddenField(approvalForm, "signupApproval"),
      });
      expect(allowed.status).toBe(303);
      const returned = new URL(allowed.headers.get("location")!);
      expect(returned.origin + returned.pathname).toBe(clientReturn);
      expect(returned.searchParams.get("state")).toBe("signup-handoff");
      expect(returned.href).not.toContain(encodeURIComponent(phone));
      expect(returned.href).not.toContain(phoneCode);

      const exchanged = await tokenRequest(env, domain, {
        grant_type: "authorization_code", code: returned.searchParams.get("code")!, redirect_uri: clientReturn,
        client_id: clientId, code_verifier: VERIFIER,
      });
      expect(exchanged.res.status).toBe(200);
      const auth = { token: exchanged.body.access_token };
      expect(await connector.store.sql`select app_id,person_id from oauth.grants where client_id=${clientId}`)
        .toEqual([{ app_id: "friendship", person_id: person.id }]);
      const check = () => call(env, `${origin}/mcp`, "check_status", { app: "friendship" }, auth);
      expect((await check()).body?.result.structuredContent).toMatchObject({ app: "friendship", status: membership!.state });
      const about = "I like hiking and would like to meet a walking group.";
      const save = () => call(env, `${origin}/mcp`, "submit_profile", { about }, auth);
      expect((await save()).body?.result.structuredContent).toMatchObject({ app: "friendship", submitted: true });
      expect((await save()).body?.result.structuredContent).toMatchObject({ app: "friendship", submitted: true });
      expect(intake).toHaveBeenCalledExactlyOnceWith(person.id, "friendship", phone, about);
      expect((await check()).body?.result.structuredContent).toMatchObject({ app: "friendship", status: expect.stringMatching(/^(active|onboarding)$/) });

      // spec/connectorTools.md, "Read saved profile fields only for this app's active member"
      const read = (token: string) => call(env, `${origin}/mcp`, "read_profile", { app: "friendship" }, { token });
      expect((await read(auth.token)).res.status).toBe(403);
      params.set("scope", "profile:read");
      const readConsent = await browser(`/oauth/authorize?${params}`);
      expect(readConsent.status).toBe(200);
      const readForm = await readConsent.text();
      expect(readForm).toContain("Read the profile you saved for this app and what this app finds for you");
      const readApproval = await browser("/oauth/authorize/consent", {
        rid: hiddenField(readForm, "rid"), decision: "approve",
      });
      expect(readApproval.status).toBe(303);
      const readCode = new URL(readApproval.headers.get("location")!).searchParams.get("code")!;
      const readToken = await tokenRequest(env, domain, {
        grant_type: "authorization_code", code: readCode, redirect_uri: clientReturn,
        client_id: clientId, code_verifier: VERIFIER,
      });
      expect(readToken.body.scope).toBe("profile:read");
      const savedProfile = await read(readToken.body.access_token);
      expect(savedProfile.body?.result.structuredContent).toMatchObject({ app: "friendship", profile: { first_name: "Ari", home_region: "nyc" } });
      expect(savedProfile.text).not.toContain(phone);
      expect(intake).toHaveBeenCalledTimes(1);

      // The connector can still confirm this app's existing membership while its intake runtime is unavailable.
      const partial = new NetworkService({
        url, clock, instance: "agent-signup-unavailable-intake", log: () => {}, photoStorage: null, notify: false,
        env: { PLATFORM_ENV: "dev" }, networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
      });
      try {
        await partial.start();
        const live = await createServiceMcp(partial, { databaseUrl: url, migrate: false, log: () => {}, env: { PLATFORM_ENV: "dev" } });
        if (!live || !(live.store instanceof PgOAuthStore)) throw new Error("Expected a shared database-backed connector");
        try {
          const partialEnv = { ...env, fetch: async (request: Request) => (await live.fetch(request))! };
          const status = await call(partialEnv, `${origin}/mcp`, "check_status", {}, auth);
          expect(status.body?.result.structuredContent).toMatchObject({ app: "friendship", status: "active" });
          expect(await partial.runtimeOfMember("friendship", membership!.memberId)).toBeUndefined();
          const refused = await call(partialEnv, `${origin}/mcp`, "submit_profile", { about: "I like photography." }, auth);
          expect(refused.body?.result.structuredContent).toMatchObject({
            app: "friendship", submitted: false, status: "active",
            next_step: "Profile delivery is unavailable. Check your app status before making changes.",
          });
          expect(await live.store.sql`select accepted from oauth.profile_submissions`).toEqual([{ accepted: true }]);
        } finally {
          await live.store.close();
        }
      } finally {
        await partial.close();
      }
    } finally {
      await server.stop(true);
      await connector.store.close();
    }
  } finally {
    await service.close();
    await dropTestDb();
  }
}, 60_000);


type SignupWorld = {
  service: NetworkService;
  clock: SimClock;
  connector: NonNullable<Awaited<ReturnType<typeof createServiceMcp>>> & { store: PgOAuthStore };
  env: ReturnType<typeof setup>;
  harness: ReturnType<typeof setup>;
};

async function withSignupWorld(networks: string[], run: (w: SignupWorld) => Promise<void>, options: { photoStorage?: PhotoStorage; tokens?: string } = {}) {
  const url = await testDb();
  const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
  const harness = setup();
  const service = new NetworkService({
    url, clock, instance: "agent-signup-paths-test", log: () => {}, photoStorage: options.photoStorage ?? null, tokens: options.tokens, notify: false,
    env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off", SERVICE_TURN_SECRET: signupTurnSecret },
    networks: networks.map(id => ({ id, matchingEnabled: false })),
    publicApi: { minStartMs: 0, minVerifyMs: 0, otp: harness.provider },
  });
  try {
    await service.start();
    const connector = await createServiceMcp(service, { databaseUrl: url, migrate: false, log: () => {}, env: { PLATFORM_ENV: "dev" } });
    if (!connector || !(connector.store instanceof PgOAuthStore)) throw new Error("Expected the database-backed connector");
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req, socket) {
      return await connector.fetch(req, socket) ?? service.publicFetch(req, socket);
    } });
    try {
      const env = { ...harness, fetch: async (req: Request) => {
        const target = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.set("host", target.host);
        return fetchWithHost(new URL(target.pathname + target.search, server.url), {
          headers, method: req.method, redirect: "manual", ...(req.body ? { body: await req.arrayBuffer() } : {}),
        });
      } };
      await run({ service, clock, connector: connector as SignupWorld["connector"], env, harness });
    } finally {
      await server.stop(true);
      await connector.store.close();
    }
  } finally {
    await service.close();
    await dropTestDb();
  }
}

function browserOn(w: SignupWorld, site: string) {
  const cookies = new Map<string, string>();
  return async (path: string, fields?: Record<string, string>) => {
    const header = [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
    const response = await w.env.fetch(new Request(`https://${site}${path}`, {
      headers: { cookie: header, ...(fields ? { origin: `https://${site}`, "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(fields ? { method: "POST", body: new URLSearchParams(fields) } : {}),
    }));
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";")[0]!;
      const at = pair.indexOf("=");
      const name = pair.slice(0, at), token = pair.slice(at + 1);
      if (token) cookies.set(name, token);
      else cookies.delete(name);
    }
    return response;
  };
}

type Browser = ReturnType<typeof browserOn>;

async function openConnection(w: SignupWorld, site: string, browser: Browser, state: string) {
  const registration = await register(w.env, site);
  expect(registration.res.status).toBe(201);
  const clientId = registration.body.client_id as string;
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: clientReturn, state,
    code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "membership:read profile:write",
  });
  const page = await browser(`/oauth/authorize?${params}`);
  expect(page.status).toBe(200);
  return { clientId, html: await page.text() };
}

async function confirmPhone(w: SignupWorld, browser: Browser, rid: string, number: string) {
  expect((await browser("/oauth/authorize/phone", { rid, phone: number })).status).toBe(200);
  const code = w.harness.provider.last(number);
  if (!code) throw new Error("No phone code sent to the fixture provider");
  const verified = await browser("/oauth/authorize/code", { rid, code });
  expect(verified.status).toBe(200);
  return verified.text();
}

async function submitSignup(browser: Browser, rid: string, fields: Record<string, string>) {
  const opened = await browser("/oauth/authorize/signup", { rid, decision: "open" });
  expect(opened.status).toBe(200);
  const form = await opened.text();
  const sent = await browser("/oauth/authorize/signup", {
    rid, decision: "join", signupView: hiddenField(form, "signupView"), consentVersion: hiddenField(form, "consentVersion"),
    smsConsent: "yes", homeCity: "nyc", ...fields,
  });
  return { form, status: sent.status, html: await sent.text() };
}

async function exchange(w: SignupWorld, site: string, clientId: string, location: string) {
  const code = new URL(location).searchParams.get("code")!;
  const token = await tokenRequest(w.env, site, { grant_type: "authorization_code", code, redirect_uri: clientReturn, client_id: clientId, code_verifier: VERIFIER });
  expect(token.res.status).toBe(200);
  return token.body.access_token as string;
}

test.skipIf(!pgAvailable)("Allow before signup leaves a grant with no person; Finish signup is first and a later signup ends that grant", async () => {
  await withSignupWorld(["ntwrk:nyc", "friendship:nyc"], async w => {
    const site = "friends.help", number = "+12125550164";
    const browser = browserOn(w, site);
    const first = await openConnection(w, site, browser, "allow-first");
    const rid = hiddenField(first.html, "rid");
    const consent = await confirmPhone(w, browser, rid, number);
    expect(finishSignupComesFirst(consent)).toBe(true);

    const allowed = await browser("/oauth/authorize/consent", { rid, decision: "approve" });
    expect(allowed.status).toBe(303);
    const early = await exchange(w, site, first.clientId, allowed.headers.get("location")!);
    expect(await w.connector.store.sql`select person_id from oauth.grants where client_id=${first.clientId}`).toEqual([{ person_id: null }]);
    const status = (token: string) => call(w.env, `https://${site}/mcp`, "check_status", { app: "friendship" }, { token });
    expect((await status(early)).body?.result.structuredContent).toMatchObject({ app: "friendship", status: "not_joined" });
    expect(await w.service.accounts.personFor(number)).toBeUndefined();

    const second = await openConnection(w, site, browser, "signup-second");
    expect(second.html).toContain('action="/oauth/authorize/signup"');
    expect(finishSignupComesFirst(second.html)).toBe(true);
    const rid2 = hiddenField(second.html, "rid");
    const joined = await submitSignup(browser, rid2, { firstName: "Noa", birthdate: "1995-01-15" });
    expect(joined.status).toBe(200);
    expect(joined.html).toContain("Signup confirmed.");
    expect(joined.html).not.toContain('action="/oauth/authorize/signup"');
    const person = await w.service.accounts.personFor(number);
    if (!person) throw new Error("No person after signup");

    expect((await status(early)).res.status).toBe(401);
    const approved = await browser("/oauth/authorize/consent", { rid: rid2, decision: "approve", signupApproval: hiddenField(joined.html, "signupApproval") });
    expect(approved.status).toBe(303);
    const later = await exchange(w, site, second.clientId, approved.headers.get("location")!);
    expect((await status(later)).body?.result.structuredContent).toMatchObject({ app: "friendship", status: expect.stringMatching(/^(active|onboarding)$/) });
  });
}, 60_000);

test.skipIf(!pgAvailable)("slop.date: a birthday under 13 typed on the signup page is refused and a higher age later does not undo it", async () => {
  await withSignupWorld(["love:nyc"], async w => {
    const site = "slop.date", number = "+12125550165";
    const browser = browserOn(w, site);
    const opened = await openConnection(w, site, browser, "under-13");
    const rid = hiddenField(opened.html, "rid");
    const consent = await confirmPhone(w, browser, rid, number);
    expect(finishSignupComesFirst(consent)).toBe(true);

    const refused = await submitSignup(browser, rid, { firstName: "Kit", birthdate: "2014-01-15" });
    expect(refused.status).toBe(400);
    expect(refused.html).toContain("You can’t join this app with the birthday entered.");
    expect(refused.html).not.toContain('name="code"');
    expect(refused.html).not.toContain("2014-01-15");
    expect(await w.service.accounts.personFor(number)).toBeUndefined();
    expect(await w.service.people.ageFloorRecord(w.service.accounts.phoneHash(number)).then(floor => floor?.age)).toBe(12);
    expect(await w.connector.store.sql`select first_name from platform.memberships where first_name = 'Kit'`).toEqual([]);
    expect(await w.connector.store.sql`select person_id from platform.signup_eligibility`).toEqual([]);
    expect(await w.connector.store.sql`select e164 from platform.sessions where e164 = ${number}`).toEqual([]);

    w.clock.advance(HOUR);
    const reopened = await openConnection(w, site, browser, "under-13-retry");
    const retryRid = hiddenField(reopened.html, "rid");
    await confirmPhone(w, browser, retryRid, number);
    const retried = await submitSignup(browser, retryRid, { firstName: "Kit", birthdate: "1996-01-15" });
    expect(retried.status).toBe(400);
    expect(retried.html).toContain("You can’t join this app with the birthday entered.");
    expect(retried.html).not.toContain("Signup confirmed.");
    expect(await w.connector.store.sql`select id from platform.people where birth_date in (20140115,19960115)`).toEqual([]);
    expect(await w.service.accounts.personFor(number)).toBeUndefined();
    expect(await w.connector.store.sql`select id from oauth.grants where client_id in (${opened.clientId}, ${reopened.clientId})`).toEqual([]);
  });
}, 60_000);

test.skipIf(!pgAvailable)("friends.help: verified connector signup keeps a teen's private exact birthday for friendship eligibility", async () => {
  await withSignupWorld(["ntwrk:nyc", "friendship:nyc"], async w => {
    const site = "friends.help", number = "+12125550166";
    const browser = browserOn(w, site);
    const opened = await openConnection(w, site, browser, "teen");
    const rid = hiddenField(opened.html, "rid");
    await confirmPhone(w, browser, rid, number);
    const invalidBirthdays = ["", "2011-1-15", "2011-02-29", "2026-10-10", "1905-10-08"];
    for (const birthdate of invalidBirthdays) {
      const refused = await submitSignup(browser, rid, { firstName: "Jo", birthdate });
      expect(refused.status).toBe(400);
      expect(refused.html).toContain('id="signup-birthdate-error"');
      if (birthdate) expect(refused.html).not.toContain(birthdate);
      expect(await w.service.accounts.personFor(number)).toBeUndefined();
    }
    const joined = await submitSignup(browser, rid, { firstName: "Jo", birthdate: "2011-01-15" });
    expect(joined.status).toBe(200);
    expect(joined.form).toMatch(/<input\b(?=[^>]*\bname="birthdate")(?=[^>]*\btype="date")[^>]*>/);
    expect(joined.form).not.toContain('name="age"');
    expect(joined.html).toContain("Signup confirmed.");
    const person = await w.service.accounts.personFor(number);
    if (!person) throw new Error("No person after a teen signup");
    expect(await w.service.people.getMembership(person.id, "friendship")).toMatchObject({ firstName: "Jo" });
    const lowest = await w.service.accounts.lowestAge(number, person);
    expect(lowest).toBe(15);
    expect(canBeMatched(lowest)).toBe(false);
    expect(await w.service.accounts.ageRecord(number, person)).toMatchObject({ birthKey: 20110115, birthExact: true, ageConflict: false });
    expect(joined.html).not.toContain("2011-01-15");
    expect(joined.html).not.toContain("20110115");
    expect((await w.service.people.getMembership(person.id, "friendship"))?.profile).toEqual({ homeCity: "nyc" });
  });
}, 60_000);

test.skipIf(!pgAvailable)("verified direct site signup keeps an exact 18-year-old peer date and no raw date outside the eligible age range", async () => {
  await withSignupWorld(["friendship:nyc"], async w => {
    const directSignup = async (phone: string, birthdate: string) => {
      const post = (path: string, body: unknown, cookie?: string) => w.env.fetch(new Request(`https://friends.help${path}`, {
        method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      }));
      expect((await post("/api/auth/otp/start", { phone })).status).toBe(200);
      const verified = await post("/api/auth/otp/verify", { phone, code: w.harness.provider.last(phone) });
      expect(verified.status).toBe(200);
      const cookie = verified.headers.getSetCookie()[0]?.split(";")[0];
      expect(cookie).toBeDefined();
      return post("/api/join", { firstName: "Ari", birthdate, homeCity: "nyc", consent: { sms: true, version: APPS.friendship.consent.version } }, cookie);
    };
    const peer = "+12125550188", older = "+12125550189", underage = "+12125550190", teen = "+12125550191";
    const peerSignup = await directSignup(peer, "2008-10-09");
    expect(peerSignup.status).toBe(200);
    expect(await peerSignup.text()).not.toMatch(/2008-10-09|20081009|birthKey|birthDate/);
    const peerPerson = await w.service.accounts.personFor(peer);
    expect(await w.service.accounts.ageRecord(peer, peerPerson)).toMatchObject({ age: 18, maxAge: 18, birthKey: 20081009, birthExact: true });
    expect(await w.connector.store.sql`select person_id from platform.signup_eligibility where person_id = ${peerPerson!.id}`).toEqual([]);

    const olderSignup = await directSignup(older, "2007-10-09");
    expect(olderSignup.status).toBe(200);
    const olderPerson = await w.service.accounts.personFor(older);
    expect(await w.service.accounts.ageRecord(older, olderPerson)).toMatchObject({ age: 19, birthExact: false });
    expect(await w.connector.store.sql`select birth_date from platform.people where id = ${olderPerson!.id}`).toEqual([{ birth_date: null }]);

    expect((await directSignup(teen, "2009-10-09")).status).toBe(200);
    const staffPeerAge = await w.connector.store.sql.begin(async tx => {
      await tx`set local role network_observatory_cross_app`;
      return tx`select * from platform.observatory_person_ages where person_id = ${peerPerson!.id}`;
    });
    expect(staffPeerAge).toEqual([{ person_id: peerPerson!.id, age: expect.any(Number) }]);
    const teenPerson = (await w.service.accounts.personFor(teen))!;
    const runtime = w.service.runtimeFor("friendship")!;
    const now = w.clock.now();
    const side = async (personId: string) => {
      const snapshot = await runtime.scoped(tx => loadSnapshot(tx, now, { app: "friendship" }));
      const member = await w.service.people.getMembership(personId, "friendship");
      const row = snapshot.members.find(m => m.id === member?.memberId);
      if (!row) throw new Error("Missing joined Friendship member in the runtime age snapshot");
      return { adult: canBeMatched(row.age), ready: teenReady(row.birthExact === true, !!row.ageConflict, false, false, false,
        !!row.teenBarred || !!row.teenHeld, !!row.ageCheckFailed, !!row.ageCheckPassed), birthKey: row.birthKey ?? 0 };
    };
    const firstDay = earliestDayKeyOf(now), lastDay = latestDayKeyOf(now);
    const staff = { id: "fixture-safety", roles: ["safety" as const], grants: [{ role: "safety" as const, app: "friendship" as const }], via: "sso" as const };
    for (const person of [teenPerson, peerPerson!]) {
      expect(groupAgeAllowed(true, true, firstDay, lastDay, [await side(teenPerson.id), await side(peerPerson!.id)])).toBe(false);
      const member = await w.service.people.getMembership(person.id, "friendship");
      expect(await w.service.verify(staff, runtime, member!.memberId, "age", "pass", "confirmed by safety")).toEqual({ ok: true });
    }
    const teenSide = await side(teenPerson.id);
    expect(groupAgeAllowed(true, true, firstDay, lastDay, [teenSide, await side(peerPerson!.id)])).toBe(true);
    expect(groupAgeAllowed(true, true, firstDay, lastDay, [teenSide, await side(olderPerson!.id)])).toBe(false);
    expect(groupAgeAllowed(true, false, firstDay, lastDay, [teenSide, await side(peerPerson!.id)])).toBe(false);

    const declined = await directSignup(underage, "2014-10-09");
    expect(declined.status).toBe(400);
    expect(await declined.json()).toMatchObject({ error: "under_age" });
    expect(await w.service.accounts.personFor(underage)).toBeUndefined();
    expect(await w.service.people.ageFloorRecord(w.service.accounts.phoneHash(underage))).toMatchObject({ age: 12 });
    expect(await w.connector.store.sql`select id from platform.people where birth_date in (20071009,20141009)`).toEqual([]);
  });
}, 60_000);

test.skipIf(!pgAvailable)("a browser birthday advances account and matching ages while a lower recorded age stays binding", async () => {
  await withSignupWorld(["friendship:nyc"], async w => {
    const site = "friends.help";
    const firstNumber = "+12125550178", secondNumber = "+12125550179", previousAdultNumber = "+12125550180";
    await w.service.accounts.recordAge(secondNumber, undefined, 16);

    const previousAdult = await w.service.accounts.createPerson(previousAdultNumber, "otp_sms", 30);
    await w.connector.store.sql`insert into platform.photos(id,person_id,app_id,storage_key,content_type,bytes,sha256,consent_version,created_at)
      values ('fixture-private-photo',${previousAdult.id},'love','fixture-private-storage','image/jpeg',1,'fixture-sha','fixture-consent',${new Date(w.clock.now())})`;

    for (const number of [firstNumber, secondNumber, previousAdultNumber]) {
      const browser = browserOn(w, site);
      const opened = await openConnection(w, site, browser, `birthday-${number}`);
      const rid = hiddenField(opened.html, "rid");
      await confirmPhone(w, browser, rid, number);
      const joined = await submitSignup(browser, rid, { firstName: "Jo", birthdate: "2008-10-10" });
      expect(joined.status).toBe(200);
      expect(joined.html).toContain("Signup confirmed.");
    }

    expect(await w.connector.store.sql`select id from platform.photos where person_id=${previousAdult.id} and deleted_at is null`).toEqual([]);

    const runtime = w.service.runtimeFor("friendship");
    if (!runtime) throw new Error("No Friendship runtime after signup");
    const agesFor = async (number: string) => {
      const person = await w.service.accounts.personFor(number);
      if (!person) throw new Error("No person after signup");
      const membership = await w.service.people.getMembership(person.id, "friendship");
      if (!membership) throw new Error("No Friendship membership after signup");
      return {
        account: await w.service.accounts.lowestAge(number, person),
        matching: await runtime.scoped(async tx => (await tx`select age from platform.matching_ages
          where app_id = 'friendship' and member_id = ${membership.memberId}`)[0]?.age),
      };
    };

    const firstPerson = (await w.service.accounts.personFor(firstNumber))!;
    const firstMembership = (await w.service.people.getMembership(firstPerson.id, "friendship"))!;
    const cachedMinor = () => runtime.readState(n => n.memberList().find(member => member.id === firstMembership.memberId)?.minor);

    w.clock.set(Date.UTC(2026, 9, 10, 11, 59, 59));
    expect(await agesFor(firstNumber)).toEqual({ account: 17, matching: 17 });
    expect(await cachedMinor()).toBe(true);
    expect(await agesFor(previousAdultNumber)).toEqual({ account: 17, matching: 17 });
    w.clock.advance(1_000);
    expect.soft(await agesFor(firstNumber)).toEqual({ account: 18, matching: 18 });
    expect(await agesFor(secondNumber)).toEqual({ account: 16, matching: 16 });
    expect(await w.service.accounts.ageRecord(secondNumber, await w.service.accounts.personFor(secondNumber)))
      .toMatchObject({ age: 16, birthExact: false, ageConflict: true });

    await runtime.tick();
    expect(await cachedMinor()).toBe(false);
    expect(firstMembership.profile).toEqual({ homeCity: "nyc" });
    const staffAge = await runtime.scoped(async tx => {
      await tx`set local role network_observatory_friendship`;
      const [rights] = await tx`select has_table_privilege(current_user, 'platform.signup_eligibility', 'select') as reads_private_date`;
      expect(rights?.reads_private_date).toBe(false);
      const row = await tx`select app_id, member_id, age, banned, staff_held, report_held
        from platform.matching_ages_friendship where member_id = ${firstMembership.memberId}`;
      await tx`select set_config('app.age_as_of', '2000-01-01T00:00:00Z', true)`;
      expect(await tx`select app_id, member_id, age, banned, staff_held, report_held
        from platform.matching_ages_friendship where member_id = ${firstMembership.memberId}`).toEqual(row);
      return row;
    });
    expect(staffAge).toEqual([{ app_id: "friendship", member_id: firstMembership.memberId, age: expect.any(Number),
      banned: false, staff_held: false, report_held: false }]);

    const crossAppAge = await runtime.scoped(async tx => {
      await tx`set local role network_observatory_cross_app`;
      const [rights] = await tx`select has_table_privilege(current_user, 'platform.signup_eligibility', 'select') as reads_private_date`;
      expect(rights?.reads_private_date).toBe(false);
      return tx`select * from platform.observatory_person_ages where person_id = ${firstPerson.id}`;
    });
    expect(crossAppAge).toEqual([{ person_id: firstPerson.id, age: staffAge[0]?.age }]);

    await w.service.accounts.deleteAll({ e164: firstNumber, personId: firstPerson.id });
    expect(await w.service.people.ageStanding(firstPerson.id, null).then(standing => standing.signup)).toBeUndefined();

  });
}, 60_000);

test.skipIf(!pgAvailable)("ntwrk.party: the signup page requires an invitation and refuses a missing or unknown one", async () => {
  await withSignupWorld(["ntwrk:nyc", "friendship:nyc"], async w => {
    const site = "ntwrk.party", number = "+12125550167";
    const browser = browserOn(w, site);
    const opened = await openConnection(w, site, browser, "invite-only");
    const rid = hiddenField(opened.html, "rid");
    const consent = await confirmPhone(w, browser, rid, number);
    expect(finishSignupComesFirst(consent)).toBe(true);

    const missing = await submitSignup(browser, rid, { firstName: "Ash", birthdate: "1993-01-15", invitation: "" });
    expect(missing.form).toMatch(/<input\b(?=[^>]*\sname="invitation")(?=[^>]*\srequired)[^>]*>/);
    expect(missing.status).toBe(400);
    expect(missing.html).toContain("Enter a valid invitation for this app.");

    const unknown = await submitSignup(browser, rid, { firstName: "Ash", birthdate: "1993-01-15", invitation: "A".repeat(43) });
    expect(unknown.status).toBe(400);
    expect(unknown.html).toContain("Enter a current invitation for this app.");
    expect(await w.service.accounts.personFor(number)).toBeUndefined();
    expect(await w.connector.store.sql`select id from oauth.grants where client_id=${opened.clientId}`).toEqual([]);
  });
}, 60_000);

// spec/memberAge.md, "A private signup date can end a birthday-only minor restriction"
test.skipIf(!pgAvailable)("failed browser enrollment preserves only the private age of earlier accepted signups", async () => {
  let blockedPhoto: string | undefined = "02-first-photo";
  const remove = vi.fn(async (key: string) => { if (key === blockedPhoto) throw new Error("fixture object removal failed"); });
  const storage: PhotoStorage = { kind: "local", put: async () => {}, get: async () => undefined, delete: remove };
  await withSignupWorld(["friendship:nyc", "ntwrk:nyc"], async w => {
    const number = "+12125550184";
    const person = await w.service.accounts.createPerson(number, "otp_sms", null);
    const sql = w.connector.store.sql;
    const addPriorPhoto = async (id: string) => sql`insert into platform.photos
      (id, person_id, app_id, storage_key, content_type, bytes, sha256, consent_version, created_at)
      values (${id}, ${person.id}, 'love', ${id}, 'image/jpeg', 1, 'fixture-sha', 'fixture-consent', ${new Date(w.clock.now())})`;
    const openVerified = async (site: string, state: string) => {
      w.clock.advance(HOUR);
      const browser = browserOn(w, site);
      const opened = await openConnection(w, site, browser, state);
      const rid = hiddenField(opened.html, "rid");
      return { browser, rid, verified: await confirmPhone(w, browser, rid, number) };
    };
    const signup = async (site: string, state: string, birthdate: string, invitation?: string) => {
      const { browser, rid } = await openVerified(site, state);
      return submitSignup(browser, rid, { firstName: "Jo", birthdate, ...(invitation === undefined ? {} : { invitation }) });
    };
    const privateRow = () => sql`select initial_minor_age, eligible_at from platform.signup_eligibility where person_id = ${person.id}`;
    const membership = (app: "friendship" | "ntwrk") => w.service.people.getMembership(person.id, app);
    const firstDate = Date.UTC(2026, 9, 10, 12), laterDate = Date.UTC(2027, 9, 10, 12);

    await addPriorPhoto("01-first-photo");
    await addPriorPhoto("02-first-photo");
    expect((await signup("friends.help", "failed-first", "2008-10-10")).status).toBe(503);
    expect(await privateRow()).toEqual([]);
    expect(await sql`select birth_date from platform.people where id = ${person.id}`).toEqual([{ birth_date: null }]);
    expect(await membership("friendship")).toBeUndefined();
    expect(await sql`select id from network.members where person_id = ${person.id}`).toEqual([]);
    expect(await sql`select state from platform.consent_events where e164 = ${number} and app_id = 'friendship'`).toEqual([]);
    expect(await sql`select id from platform.photos where person_id = ${person.id}`).toEqual([{ id: "02-first-photo" }]);

    blockedPhoto = undefined;
    expect((await signup("friends.help", "confirmed-first", "2008-10-10")).html).toContain("Signup confirmed.");
    expect(await privateRow()).toEqual([{ initial_minor_age: 17, eligible_at: new Date(firstDate) }]);
    expect((await openVerified("friends.help", "existing-member")).verified).not.toContain("Finish signup");

    const seed = await w.service.fetch(new Request("http://127.0.0.1/apps/ntwrk/invite/seed", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-signup-seed" },
      body: JSON.stringify({ batchId: "8e43de36-74a3-4e40-96f4-a482a53dc1a8",
        invitations: [{ phone: number, city: "nyc", vouch: "Fixture staff knows the recipient through a local meetup." }] }),
    }));
    expect(seed.status).toBe(200);
    const invitation = new URLSearchParams(new URL((await seed.json()).invitations[0].link).hash.slice(1)).get("invite");
    if (!invitation) throw new Error("Expected the fixture invitation token");

    blockedPhoto = "prior-photo";
    await addPriorPhoto("prior-photo");
    expect((await signup("ntwrk.party", "failed-later", "2009-10-10", invitation)).status).toBe(503);
    expect(await privateRow()).toEqual([{ initial_minor_age: 17, eligible_at: new Date(firstDate) }]);
    expect(await sql`select birth_date from platform.people where id = ${person.id}`).toEqual([{ birth_date: 20081010 }]);
    expect(await membership("friendship")).toMatchObject({ state: "active" });
    expect(await membership("ntwrk")).toBeUndefined();
    expect(await sql`select state from platform.consent_events where e164 = ${number} and app_id = 'ntwrk'`).toEqual([]);
    expect(await sql`select closed_at from platform.seed_invitations`).toEqual([{ closed_at: null }]);

    blockedPhoto = undefined;
    expect((await signup("ntwrk.party", "confirmed-later", "2009-10-10", invitation)).html).toContain("Signup confirmed.");
    expect(await privateRow()).toEqual([{ initial_minor_age: 16, eligible_at: new Date(laterDate) }]);
    const current = (await membership("ntwrk"))!;
    expect(await w.service.people.saveSignupAge(current, number, w.service.accounts.phoneHash(number), {
      initialMinorAge: 17, eligibleAt: firstDate,
    }, w.clock.now())).toBe(true);
    expect(await w.service.people.saveSignupAge({ ...current, memberId: "replaced-attempt" }, number, w.service.accounts.phoneHash(number), {
      initialMinorAge: 15, eligibleAt: laterDate + HOUR,
    }, w.clock.now())).toBe(false);
    expect(await privateRow()).toEqual([{ initial_minor_age: 16, eligible_at: new Date(laterDate) }]);
    expect(remove).toHaveBeenCalledTimes(5);
    expect(await sql`select member_id from platform.seed_invitation_attributions`).toEqual([{ member_id: current.memberId }]);
  }, { photoStorage: storage, tokens: "admin@ntwrk:fixture-signup-seed" });
}, 60_000);

test.skipIf(!pgAvailable)("cross-app signup does not freeze a temporary browser birthday age in a network member", async () => {
  await withSignupWorld(["friendship:nyc", "career:nyc"], async w => {
    const site = "friends.help";
    const signedJoin = async (number: string, age: number) => {
      const input: TurnRequest = { channel: "blooio", from: number, to: null, transport: "imessage", app: publicAppId("career"),
        messageId: `signup-age-partner-${age}`, text: `Career, Jo, ${age}, New York`, receivedAt: w.clock.now() };
      const body = JSON.stringify(input);
      const signature = await svcSign(signupTurnSecret, { method: "POST", path: TURN_PATH, id: input.messageId, body,
        nowS: Math.floor(w.clock.now() / 1000) });
      const reply = await w.service.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, {
        method: "POST", body, headers: { "content-type": "application/json", ...signature },
      }));
      expect(reply.status).toBe(200);
      expect(await reply.json()).toMatchObject({ outcome: "handled", app: publicAppId("career"), reason: "joined" });
    };
    const typedJoin = async (number: string, age: number) => {
      w.clock.advance(31_000);
      const post = (path: string, body: unknown, cookie?: string) => w.env.fetch(new Request(`https://peon.biz${path}`, {
        method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      }));
      expect((await post("/api/auth/otp/start", { phone: number })).status).toBe(200);
      const verified = await post("/api/auth/otp/verify", { phone: number, code: w.harness.provider.last(number) });
      expect(verified.status).toBe(200);
      const cookie = verified.headers.getSetCookie()[0]?.split(";")[0];
      expect(cookie).toBeDefined();
      const reply = await post("/api/join", { firstName: "Jo", age, homeCity: "nyc", consent: { sms: true, version: APPS.career.consent.version } }, cookie);
      expect(reply.status).toBe(200);
      expect(await reply.json()).toMatchObject({ ok: true });
    };
    const scenarios = [
      { number: "+12125550181", age: 25, before: 17, after: 18, join: signedJoin },
      { number: "+12125550182", age: 16, before: 16, after: 16, join: signedJoin },
      { number: "+12125550183", age: 27, before: 17, after: 18, join: typedJoin },
    ];
    for (const { number, age, join } of scenarios) {
      const browser = browserOn(w, site);
      const opened = await openConnection(w, site, browser, `signup-age-lifecycle-${age}`);
      const rid = hiddenField(opened.html, "rid");
      await confirmPhone(w, browser, rid, number);
      const joined = await submitSignup(browser, rid, { firstName: "Jo", birthdate: "2008-10-10" });
      expect(joined).toMatchObject({ status: 200, html: expect.stringContaining("Signup confirmed.") });
      await join(number, age);
    }
    const friendship = w.service.runtimeFor("friendship")!;
    const career = w.service.runtimeFor("career")!;
    const ages = async (number: string) => {
      const person = (await w.service.accounts.personFor(number))!;
      const member = async (runtime: typeof friendship) => {
        const membership = await w.service.people.getMembership(person.id, runtime.app.id);
        if (!membership) throw new Error(`Missing ${runtime.app.id} fixture membership`);
        const ages = await runtime.scoped(async tx => (await tx`select a.age as effective, m.age as recorded
          from network.members m join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
          where m.app_id=${runtime.app.id} and m.id=${membership.memberId}`)[0]);
        const minor = await runtime.readState(n => n.memberList().find(member => member.id === membership.memberId)?.minor);
        return { ...ages, minor };
      };
      return { account: await w.service.accounts.lowestAge(number, person), friendship: await member(friendship), career: await member(career) };
    };
    w.clock.set(Date.UTC(2026, 9, 10, 11, 59, 59));
    for (const { number, before } of scenarios) {
      expect(await ages(number)).toMatchObject({ account: before, friendship: { effective: before, minor: true }, career: { effective: before, minor: true } });
    }
    w.clock.advance(1_000);
    await friendship.tick();
    await career.tick();
    for (const { number, age, after } of scenarios) {
      const minor = !canBeMatched(after);
      expect(await ages(number)).toMatchObject({ account: after, friendship: { effective: after, minor }, career: { effective: after, recorded: age, minor } });
    }
  });
}, 60_000);

// spec/photoRetention.md, "Consent, adult eligibility, and a valid image precede storage"
test.skipIf(!pgAvailable)("cross-app minor signup refuses and removes an in-flight adult photo upload", async () => {
  const objects = new Map<string, Uint8Array>();
  let enterPut!: (key: string) => void;
  let releasePut!: () => void;
  const enteredPut = new Promise<string>(resolve => { enterPut = resolve; });
  const releasedPut = new Promise<void>(resolve => { releasePut = resolve; });
  let puts = 0;
  const storage: PhotoStorage = {
    kind: "local",
    async put(key, bytes) {
      puts++;
      if (puts === 2) {
        enterPut(key);
        await releasedPut;
      }
      objects.set(key, bytes);
    },
    async get(key) { return objects.get(key); },
    async delete(key) { objects.delete(key); },
  };
  await withSignupWorld(["love:nyc", "friendship:nyc"], async w => {
    const number = "+12125550186";
    let cookie = "";
    const love = (path: string, method: string, body?: BodyInit, headers?: Record<string, string>) =>
      w.env.fetch(new Request("https://slop.date" + path, {
        method, body, headers: { cookie, origin: "https://slop.date", ...headers },
      }));
    const json = (path: string, body: unknown) => love(path, "POST", JSON.stringify(body), { "content-type": "application/json" });
    expect((await json("/api/auth/otp/start", { phone: number })).status).toBe(200);
    const verified = await json("/api/auth/otp/verify", { phone: number, code: w.harness.provider.last(number) });
    expect(verified.status).toBe(200);
    cookie = verified.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    expect(cookie).toMatch(/^sid_love=/);
    const joinedLove = await json("/api/join", {
      firstName: "Jo", age: 29, homeCity: "nyc", consent: { sms: true, version: APPS.love.consent.version },
    });
    expect(joinedLove.status).toBe(200);
    expect(await joinedLove.json()).toMatchObject({ ok: true });
    cookie = joinedLove.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
    const person = await w.service.accounts.personFor(number);
    if (!person) throw new Error("No verified Love person");

    const upload = () => love("/api/photos", "POST", Uint8Array.from([255,216,255,218,0,2,1,255,217]), {
      "content-type": "image/jpeg", "x-photo-consent": PHOTO_CONSENT.version,
    });
    const list = async () => (await love("/api/photos", "GET")).json() as Promise<{ eligible: boolean; photos: { id: string }[] }>;
    const currentAge = async () => {
      const owner = await w.service.accounts.personFor(number);
      if (!owner) throw new Error("No person during photo audit");
      return w.service.accounts.lowestAge(number, owner);
    };
    const rows = () => w.connector.store.sql.unsafe<{ id: string; storage_key: string }[]>(
      "select id,storage_key from platform.photos where person_id=$1 and deleted_at is null and stored_at is not null order by id", [person.id],
    );
    expect(await currentAge()).toBe(29);
    const existingUpload = await upload();
    expect(existingUpload.status).toBe(200);
    const existing = await existingUpload.json() as { id: string };
    expect(await list()).toMatchObject({ eligible: true, photos: [{ id: existing.id }] });

    w.clock.advance(HOUR);
    const friendship = browserOn(w, "friends.help");
    const open = await openConnection(w, "friends.help", friendship, "photo-upload-age-fence");
    const rid = hiddenField(open.html, "rid");
    await confirmPhone(w, friendship, rid, number);
    const inFlight = upload();
    try {
      const delayedKey = await Promise.race([
        enteredPut,
        inFlight.then(result => { throw new Error("Upload returned before storage wait: " + result.status); }),
      ]);
      expect(await rows()).toMatchObject([{ id: existing.id }]);
      const signedUp = await submitSignup(friendship, rid, { firstName: "Jo", birthdate: "2008-10-10" });
      expect(signedUp.status).toBe(200);
      expect(signedUp.html).toContain("Signup confirmed.");
      expect(await currentAge()).toBe(17);
      const afterCleanup = await rows();
      expect(afterCleanup).toEqual([]);
      expect(objects.size).toBe(0);
      expect(await list()).toEqual(expect.objectContaining({ eligible: false, photos: [] }));

      releasePut();
      const late = await inFlight;
      expect(late.status).toBe(403);
      expect(await late.json()).toEqual({ ok: false, error: "adults_only" });
      expect(await rows()).toEqual([]);
      expect(objects.has(delayedKey)).toBe(false);
      expect(await list()).toMatchObject({ eligible: false, photos: [] });
      const freshWhileMinor = await upload();
      expect(freshWhileMinor.status).toBe(403);
      expect(puts).toBe(2);

      const birthdayBoundary = Date.UTC(2026, 9, 10, 12);
      w.clock.advance(birthdayBoundary - w.clock.now());
      expect(await currentAge()).toBe(18);
      expect(await list()).toMatchObject({ eligible: true, photos: [] });
      expect(await w.service.photos.staffLinks(person.id, "love", "https://slop.date"))
        .toEqual({ ok: true, value: [] });
    } finally {
      releasePut();
      await inFlight.catch(() => undefined);
    }
  }, { photoStorage: storage });
}, 60_000);
