// spec/lanesPage.md, "Story: Manage my relationship lanes from a link"
// spec/lanesPage.md, "Story: Reach every outcome on the lanes page"
// spec/matchLane.md, "Story: Each app offers its own lanes"
// spec/matchLane.md, "Story: Peers meet as equals"
// spec/matchLane.md, "Story: Two sides meet across a role"
// spec/siteEnrollment.md, "Story: Keep the age readings of a person and a phone"
// spec/sitePages.md, "Story: Old links never open a retired page"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { APP_IDS, type AppId } from "../../packages/platform/src/apps.ts";
import { Browser, connectMcp, newPhone, pgAvailable, rpc, signIn, startStack, toolData, type Stack } from "./harness.ts";

const T = 180_000;

let st: Stack;
let sql: SQL;

describe.skipIf(!pgAvailable)("unified signup, multi-lane enablement, and unversioned SKILL.md end to end", () => {
  beforeAll(async () => {
    st = await startStack();
    sql = new SQL({ url: st.url, max: 2 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    await st?.close();
  }, T);

  const otpCountFor = (phone: string) => st.otp.sent.filter(s => s.e164 === phone).length;

  test("all 4 sites omit ?version= on /, serve identical SKILL.md bytes for ?version=1.1.1, and serve /lanes", async () => {
    for (const app of APP_IDS) {
      const home = await st.site(app, "/");
      expect(home.status, app).toBe(200);
      const html = await home.text();
      expect(html, app).toContain("/SKILL.md");
      expect(html, app).not.toContain("?version=");

      const latest = await st.site(app, "/SKILL.md");
      const versioned = await st.site(app, "/SKILL.md?version=1.1.1");
      expect(latest.status, app).toBe(200);
      expect(versioned.status, app).toBe(200);
      const latestBytes = Buffer.from(await latest.arrayBuffer());
      const versionedBytes = Buffer.from(await versioned.arrayBuffer());
      expect(versionedBytes.equals(latestBytes), app).toBe(true);

      const lanes = await st.site(app, "/lanes");
      expect(lanes.status, app).toBe(200);
      const lanesHtml = await lanes.text();
      expect(lanesHtml, app).toContain('data-page="LanesPage"');
      if (app !== "ntwrk") {
        expect(lanesHtml.toLowerCase(), app).not.toContain("the network");
      }
    }
  }, T);

  test("adult joins peon with pre-selected business plus friendship opt-in using 1 OTP", async () => {
    const phone = newPhone();
    const browser = new Browser();
    await signIn(st, "peon", phone, browser);
    expect(otpCountFor(phone)).toBe(1);

    const info = (await (await st.site("peon", "/api/app")).json()) as { consent: { version: string } };
    const joinRes = await st.site("peon", "/api/join", {
      browser,
      json: {
        firstName: "Devon",
        birthdate: "1994-05-10",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
        domains: ["business", "friendship"],
      },
    });
    expect(joinRes.status).toBe(200);
    expect(otpCountFor(phone)).toBe(1);

    const domainsRes = await st.site("peon", "/api/me/domains", { browser });
    expect(domainsRes.status).toBe(200);
    expect(await domainsRes.json()).toEqual({
      ok: true,
      hasAccount: true,
      held: false,
      enabledDomains: ["friendship", "business"],
      availableDomains: ["dating", "friendship", "business"],
    });

    const memberships = await sql`
      select m.app_id, m.state
      from platform.memberships m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where ph.e164 = ${phone}
      order by m.app_id
    `;
    expect(memberships.map(r => [r.app_id, r.state])).toEqual([
      ["friends", "active"],
      ["peon", "active"],
    ]);

    const netMembers = await sql`
      select nm.app_id, nm.account_status, nm.participation_state
      from network.members nm
      join platform.phone_identities ph on ph.person_id = nm.person_id
      where ph.e164 = ${phone}
      order by nm.app_id
    `;
    expect(netMembers.map(r => [r.app_id, r.account_status, r.participation_state])).toEqual([
      ["friends", "active", "normal"],
      ["peon", "active", "normal"],
    ]);
  }, T);

  test("adult joins friends with 1 OTP, enables business via MCP and dating via web API with 0 extra OTPs, and isolates lanes", async () => {
    const phone = newPhone();
    const browser = new Browser();
    await signIn(st, "friends", phone, browser);
    expect(otpCountFor(phone)).toBe(1);

    const info = (await (await st.site("friends", "/api/app")).json()) as { consent: { version: string } };
    const joined = await st.site("friends", "/api/join", {
      browser,
      json: {
        firstName: "Avery",
        birthdate: "1993-08-21",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
      },
    });
    expect(joined.status).toBe(200);

    const conn = await connectMcp(st, "friends", phone, { browser, scope: "membership:read profile:write profile:read" });
    expect(conn.token?.access_token).toEqual(expect.any(String));
    expect(otpCountFor(phone)).toBe(1);

    const enableBiz = toolData(await rpc(st, "friends", "/mcp", "tools/call", {
      name: "manage_domains",
      arguments: { enable: ["business"] },
    }, conn.token!.access_token));
    expect(enableBiz).toMatchObject({
      updated: true,
      enabled_domains: ["friendship", "business"],
      blocked: [],
    });
    expect(otpCountFor(phone)).toBe(1);

    const enableDating = await st.site("friends", "/api/me/domains", {
      browser,
      json: { enable: ["dating"] },
    });
    expect(enableDating.status).toBe(200);
    expect(await enableDating.json()).toEqual({
      ok: true,
      enabledDomains: ["dating", "friendship", "business"],
      availableDomains: ["dating", "friendship", "business"],
      blocked: [],
    });
    expect(otpCountFor(phone)).toBe(1);

    const netRows = await sql`
      select nm.app_id, nm.account_status, nm.participation_state
      from network.members nm
      join platform.phone_identities ph on ph.person_id = nm.person_id
      where ph.e164 = ${phone}
      order by nm.app_id
    `;
    expect(netRows.map(r => [r.app_id, r.account_status, r.participation_state])).toEqual([
      ["friends", "active", "normal"],
      ["peon", "active", "normal"],
      ["slop", "active", "normal"],
    ]);

    const personId = (await sql`select person_id from platform.phone_identities where e164 = ${phone}`)[0].person_id as string;
    const submitted = await st.svc.submitProfile(personId, "peon", phone, "Staff systems engineer in NYC hiring Rust backend engineers for distributed storage.");
    expect(submitted).toBe("accepted");

    const peonMembers = await sql`
      select nm.id, nm.app_id
      from network.members nm
      where nm.person_id = ${personId}::uuid and nm.app_id = 'peon'
    `;
    expect(peonMembers).toHaveLength(1);

    const friendsMembers = await sql`
      select profile from platform.memberships where person_id = ${personId}::uuid and app_id = 'friends'
    `;
    expect(JSON.stringify(friendsMembers[0].profile)).not.toContain("Rust backend engineers");

    const disableDating = await st.site("friends", "/api/me/domains", {
      browser,
      json: { disable: ["dating"] },
    });
    expect(disableDating.status).toBe(200);
    const afterPause = await sql`
      select nm.app_id, nm.participation_state
      from network.members nm
      where nm.person_id = ${personId}::uuid
      order by nm.app_id
    `;
    expect(afterPause.map(r => [r.app_id, r.participation_state])).toEqual([
      ["friends", "normal"],
      ["peon", "normal"],
      ["slop", "paused"],
    ]);
  }, T);

  test("16-year-old multi-lane signup is clamped to friendship only and 12-year-old refusal holds age floor", async () => {
    const teenPhone = newPhone();
    const teenBrowser = new Browser();
    await signIn(st, "friends", teenPhone, teenBrowser);
    const info = (await (await st.site("friends", "/api/app")).json()) as { consent: { version: string } };

    const teenJoin = await st.site("friends", "/api/join", {
      browser: teenBrowser,
      json: {
        firstName: "Skye",
        birthdate: "2010-03-14",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
        domains: ["dating", "business", "friendship"],
      },
    });
    expect(teenJoin.status).toBe(200);

    const teenDomains = await st.site("friends", "/api/me/domains", { browser: teenBrowser });
    expect(teenDomains.status).toBe(200);
    expect(await teenDomains.json()).toEqual({
      ok: true,
      hasAccount: true,
      held: false,
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });

    const restrictedMemberships = await sql`
      select m.app_id
      from platform.memberships m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where ph.e164 = ${teenPhone} and m.app_id in ('slop', 'peon')
    `;
    expect(restrictedMemberships).toHaveLength(0);

    const restrictedNetwork = await sql`
      select nm.app_id
      from network.members nm
      join platform.phone_identities ph on ph.person_id = nm.person_id
      where ph.e164 = ${teenPhone} and nm.app_id in ('slop', 'peon')
    `;
    expect(restrictedNetwork).toHaveLength(0);

    const tryExpand = await st.site("friends", "/api/me/domains", {
      browser: teenBrowser,
      json: { enable: ["dating", "business"] },
    });
    expect(tryExpand.status).toBe(403);
    expect(await tryExpand.json()).toEqual({
      ok: false,
      error: "domain_not_allowed",
      blocked: [
        { domain: "dating", reason: "minor_restricted" },
        { domain: "business", reason: "minor_restricted" },
      ],
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });

    const kidPhone = newPhone();
    const kidBrowser = new Browser();
    await signIn(st, "friends", kidPhone, kidBrowser);
    const kidJoin = await st.site("friends", "/api/join", {
      browser: kidBrowser,
      json: {
        firstName: "Kid",
        birthdate: "2014-05-01",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
        domains: ["friendship"],
      },
    });
    expect(kidJoin.status).toBe(400);
    expect((await kidJoin.json()).error).toBe("under_age");

    const kidBrowser2 = new Browser();
    await signIn(st, "friends", kidPhone, kidBrowser2);
    const kidRetryAdult = await st.site("friends", "/api/join", {
      browser: kidBrowser2,
      json: {
        firstName: "Kid",
        birthdate: "1995-05-01",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
        domains: ["dating", "friendship"],
      },
    });
    expect(kidRetryAdult.status).toBe(400);
    expect((await kidRetryAdult.json()).error).toBe("under_age");

    const kidRows = await sql`
      select m.app_id
      from platform.memberships m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where ph.e164 = ${kidPhone}
    `;
    expect(kidRows).toHaveLength(0);
  }, T);
});
