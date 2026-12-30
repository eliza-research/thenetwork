import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAY } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../../packages/core/src/runtime/http.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { inferDomain } from "../src/apps.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import type { ObsCitySummary, ObsState, SafetyInfo, SearchHit, UnifiedProfile360 } from "../src/types.ts";
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";

const T = 300_000;
const long = (t: string) => t.padEnd(32, "-0123456789abcdef");

describe("inferDomain helper", () => {
  test("maps brand apps, categories, generators, and workIntroChannel deterministically", () => {
    expect(inferDomain({ app: "love" })).toBe("love");
    expect(inferDomain({ category: "romance" })).toBe("love");
    expect(inferDomain({ generator: "love_pack_v1" })).toBe("love");
    expect(inferDomain({ generator: "love_pair" })).toBe("love");
    expect(inferDomain({ app: "career" })).toBe("career");
    expect(inferDomain({ category: "professional" })).toBe("career");
    expect(inferDomain({ workIntroChannel: "WarmEmail" })).toBe("career");
    expect(inferDomain({ generator: "career_role_match" })).toBe("career");
    expect(inferDomain({ generator: "work_intro" })).toBe("career");
    expect(inferDomain({ generator: "career_circle" })).toBe("career");
    expect(inferDomain({ app: "friendship", category: "social" })).toBe("friendship");
    expect(inferDomain({ app: "ntwrk", category: "hobby" })).toBe("friendship");
    expect(inferDomain({})).toBe("friendship");
  });
});

describe("Observatory ?domains= RBAC and filtering (game mode)", () => {
  let dir: string;
  let obs: ObservatoryServer;
  const TOK = {
    admin: long("dom-admin"),
    loveRev: long("dom-rev-love"),
    careerSaf: long("dom-saf-career"),
    ntwrkAna: long("dom-ana-ntwrk"),
  };
  const as = (tok: string, path: string, init: RequestInit = {}) =>
    fetch(obs.url + path, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", ...(init.headers as Record<string, string> ?? {}) } });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "obs-domains-game-"));
    obs = await createServer({
      port: 0, development: false,
      tokens: `admin:${TOK.admin},reviewer@love:${TOK.loveRev},safety@career:${TOK.careerSaf},analyst@ntwrk:${TOK.ntwrkAna}`,
      audit: { dir: join(dir, "audit") }, lab: { dir: join(dir, "lab") },
      game: { seed: 1, personas: 24, days: 3, pushMs: 3_600_000, tickMs: 3_600_000 },
    });
    expect((await as(TOK.admin, "/api/control", { method: "POST", body: JSON.stringify({ type: "step", ms: DAY }) })).status).toBe(200);
  }, T);

  afterAll(async () => {
    await obs?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("/api/me reports permitted domains per grant", async () => {
    expect((await (await as(TOK.admin, "/api/me")).json()).domains).toEqual(["love", "friendship", "career"]);
    expect((await (await as(TOK.loveRev, "/api/me")).json()).domains).toEqual(["love"]);
    expect((await (await as(TOK.careerSaf, "/api/me")).json()).domains).toEqual(["career"]);
    expect((await (await as(TOK.ntwrkAna, "/api/me")).json()).domains).toEqual(["friendship"]);
  }, T);

  test("?domains= enforces RBAC 403 for unauthorized domains and 400 for unknown domains", async () => {
    expect((await as(TOK.admin, "/api/state?domains=love,friendship,career")).status).toBe(200);
    expect((await as(TOK.loveRev, "/api/state?domains=love")).status).toBe(200);
    expect((await as(TOK.careerSaf, "/api/state?domains=career")).status).toBe(200);
    expect((await as(TOK.ntwrkAna, "/api/state?domains=friendship")).status).toBe(200);

    for (const [tok, path] of [
      [TOK.loveRev, "/api/state?domains=career"],
      [TOK.loveRev, "/api/state?domains=love,friendship"],
      [TOK.careerSaf, "/api/state?domains=love"],
      [TOK.ntwrkAna, "/api/state?domains=love"],
      [TOK.ntwrkAna, "/api/state?domains=friendship,career"],
      [TOK.careerSaf, "/api/safety?domains=love"],
      [TOK.careerSaf, "/api/search?q=hello&domains=love"],
      [TOK.loveRev, "/api/cities?domains=career"],
    ] as const) {
      const r = await as(tok, path);
      expect([path, r.status, (await r.json()).code]).toEqual([path, 403, "forbidden"]);
    }

    const bad = await as(TOK.admin, "/api/state?domains=crypto");
    expect([bad.status, (await bad.json()).code]).toEqual([400, "unknown_domain"]);
    const empty = await as(TOK.admin, "/api/state?domains=");
    expect([empty.status, (await empty.json()).code]).toEqual([400, "unknown_domain"]);
  }, T);

  test("analyst PII scrubbing still holds under ?domains=friendship", async () => {
    const ana = await (await as(TOK.ntwrkAna, "/api/state?domains=friendship")).json() as ObsState;
    expect(ana.members.length).toBeGreaterThan(0);
    expect(ana.members.every(m => m.name.startsWith("Member ") && !("age" in m) && !("minor" in m))).toBe(true);
    expect(ana.env.label).not.toContain("NTWRK ·");
  }, T);
});

describe.skipIf(!pgAvailable)("Observatory unified multi-partition ?domains= & photo gate (Postgres)", () => {
  let url: string;
  let sql: SQL;
  let dir: string;
  let obs: ObservatoryServer;
  let fake: HttpServer;
  const photoCalls: string[] = [];
  const TOK = {
    admin: long("pg-dom-admin"),
    loveSaf: long("pg-dom-saf-love"),
    ntwrkSaf: long("pg-dom-saf-ntwrk"),
  };
  const as = (tok: string, path: string, init: RequestInit = {}) =>
    fetch(obs.url + path, { ...init, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", ...(init.headers as Record<string, string> ?? {}) } });
  const post = (tok: string, path: string, body: unknown) => as(tok, path, { method: "POST", body: JSON.stringify(body) });

  beforeAll(async () => {
    url = await testDb();
    sql = new SQL(url);
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'ntwrk'`;
      await tx`insert into network.members (id, name, home_city, account_status, age, joined_at) values
        ('n-friend', 'Nora Friend', 'nyc', 'active', 26, now()),
        ('n-love', 'Nina Unified', 'nyc', 'active', 28, now()),
        ('n-minor', 'Niko Teen', 'nyc', 'active', 16, now())`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance) values
        ('ntwrk', 'nf1', 'n-love', 'preference', 'seeks women', '{romance:seeks:woman}'::text[], 'matchable', 'said'),
        ('ntwrk', 'nf2', 'n-love', 'fact', 'engineer', '{career:entity:candidate,career:family:engineering}'::text[], 'matchable', 'said'),
        ('ntwrk', 'nf3', 'n-minor', 'preference', 'seeks', '{romance:seeks:man}'::text[], 'matchable', 'said')`;
      await tx`insert into network.messages (id, member_id, direction, body, ts) values
        ('nm1', 'n-friend', 'outbound', 'unified friendship hello', now())`;
    });
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'love'`;
      await tx`insert into network.members (id, name, home_city, account_status, age, joined_at) values
        ('s-love', 'Sasha Date', 'sf', 'active', 30, now())`;
      await tx`insert into network.messages (id, member_id, direction, body, ts) values
        ('sm1', 's-love', 'outbound', 'unified love hello', now())`;
    });
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'career'`;
      await tx`insert into network.members (id, name, home_city, account_status, age, joined_at) values
        ('p-career', 'Pat Career', 'chicago', 'active', 34, now())`;
      await tx`insert into network.messages (id, member_id, direction, body, ts) values
        ('pm1', 'p-career', 'outbound', 'unified career hello', now())`;
    });
    fake = await serveHttp({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/health") return Response.json({ ok: false, error: "fake" });
        if (/^\/members\/[^/]+\/photos$/.test(u.pathname)) {
          photoCalls.push(`${u.searchParams.get("app")}:${u.pathname}`);
          return Response.json({ ok: true, photos: [{ id: "p1", url: "https://photos.example.org/p1.jpg", expiresAt: Date.now() + 60_000 }] });
        }
        return Response.json({ error: "no route" }, { status: 404 });
      },
    });
    dir = await mkdtemp(join(tmpdir(), "obs-domains-pg-"));
    obs = await createServer({
      port: 0, development: false, mode: "real", peopleUrl: false, staffRolesUrl: false,
      audit: { dir: join(dir, "audit") }, lab: { dir: join(dir, "lab") },
      tokens: `admin:${TOK.admin},safety@love:${TOK.loveSaf},safety@ntwrk:${TOK.ntwrkSaf}`,
      real: { url, pollMs: 3_600_000, pushMs: 3_600_000, service: { url: fake.url.href, token: long("pg-dom-svc") } },
    });
  }, T);

  afterAll(async () => {
    await obs?.stop(); await fake?.stop(true);
    await sql?.close(); await dropTestDb();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("unified ?domains= merges permitted partitions and filters state, cities, safety, and search", async () => {
    const all = await (await as(TOK.admin, "/api/state?domains=love,friendship,career")).json() as ObsState;
    expect(all.members.map(m => m.id).sort()).toEqual(["n-friend", "n-love", "n-minor", "p-career", "s-love"]);

    const love = await (await as(TOK.admin, "/api/state?domains=love")).json() as ObsState;
    expect(love.members.map(m => m.id)).toContain("s-love");
    expect(love.members.map(m => m.id)).not.toContain("p-career");
    expect(love.members.map(m => m.id)).not.toContain("n-friend");

    const career = await (await as(TOK.admin, "/api/state?domains=career")).json() as ObsState;
    expect(career.members.map(m => m.id)).toEqual(["p-career"]);

    // Legacy ?app=ntwrk without ?domains= stays strictly single-app isolated.
    const legacy = await (await as(TOK.admin, "/api/state?app=ntwrk")).json() as ObsState;
    expect(legacy.members.map(m => m.id).sort()).toEqual(["n-friend", "n-love", "n-minor"]);

    // /api/cities?domains= reflects domain-filtered member counts.
    const careerCities = (await (await as(TOK.admin, "/api/cities?domains=career")).json() as { cities: ObsCitySummary[] }).cities;
    expect(careerCities.find(c => c.id === "chicago")?.memberCount).toBe(1);
    expect(careerCities.find(c => c.id === "sf")?.memberCount).toBe(0);

    // /api/search?q=...&domains= filters search results to requested domains.
    const loveHits = await (await as(TOK.admin, "/api/search?q=unified&domains=love")).json() as SearchHit[];
    expect(loveHits.map(h => h.memberId)).toEqual(["s-love"]);
    const careerHits = await (await as(TOK.admin, "/api/search?q=unified&domains=career")).json() as SearchHit[];
    expect(careerHits.map(h => h.memberId)).toEqual(["p-career"]);

    // /api/safety?domains= enforces RBAC and filters by domain.
    expect((await as(TOK.loveSaf, "/api/safety?domains=career")).status).toBe(403);
    const sf = await (await as(TOK.loveSaf, "/api/safety?domains=love")).json() as SafetyInfo;
    expect(sf.minors.members).not.toContain("n-minor");
  }, T);

  test("unified Member 360 and photo gate work on ntwrk for dating-enabled verified adults only", async () => {
    const prof = await (await as(TOK.ntwrkSaf, "/api/member/n-love/app?app=ntwrk")).json() as UnifiedProfile360;
    expect(prof.app).toBe("ntwrk");
    expect(prof.love?.photos).toBe("reason_required");
    expect(prof.career?.entity).toBe("candidate");

    // Non-love member on ntwrk -> 404 no_photos.
    const nonLove = await post(TOK.ntwrkSaf, "/api/member/n-friend/photos?app=ntwrk", { reason: "safety check 1" });
    expect([nonLove.status, (await nonLove.json()).code]).toEqual([404, "no_photos"]);

    // Minor on ntwrk with love facet -> 403 never_minor.
    const minor = await post(TOK.ntwrkSaf, "/api/member/n-minor/photos?app=ntwrk", { reason: "safety check 2" });
    expect([minor.status, (await minor.json()).code]).toEqual([403, "never_minor"]);

    // Verified love-enabled adult on ntwrk -> 200 after audit.
    const ok = await post(TOK.ntwrkSaf, "/api/member/n-love/photos?app=ntwrk", { reason: "safety check 3" });
    expect(ok.status).toBe(200);
    expect(photoCalls).toContain("ntwrk:/members/n-love/photos");

    // career / friendship still rejected with 404.
    const careerRes = await post(TOK.admin, "/api/member/p-career/photos?app=career", { reason: "safety check 4" });
    expect([careerRes.status, (await careerRes.json()).code]).toEqual([404, "no_photos"]);
  }, T);
});
