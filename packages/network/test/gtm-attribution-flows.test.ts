import { describe, expect, test } from "vitest";
import { ExternalProspectCache } from "@thenetwork/core";
import {
  bridgeCanonicalContact,
  bridgeContactDigest,
  GTM_BRIDGE_HEADERS,
  GTM_BRIDGE_PATHS,
  signGtmBridgeHeaders,
  verifyGtmBridgeAuth,
} from "@thenetwork/core/svc/gtm-bridge";
import {
  Accounts,
  APPS,
  type AppInfo,
  type JoinAttributionContext,
  MemoryPeopleStore,
  OtpService,
  SessionService,
} from "@thenetwork/platform";
import { keywordApp, parseJoinWithDraft } from "@thenetwork/platform/apps";
import {
  ATTRIBUTION_COOKIE_NAME,
  decodeCompactRefTag,
  encodeAttributionCookieValue,
  encodeCompactRefTag,
  extractSmsAttribution,
  parseAttributionCookieHeader,
} from "@thenetwork/platform/attribution-tag";
import { verifyProxyHeaders } from "@thenetwork/platform/proxy";
import { landingLinks } from "@thenetwork/ui/site";
import { handle, type Env, type ExecutionContextLike } from "../../../apps/site/deploy/router.ts";
import { encodeLandingRefTag, enrichLandingLinks } from "../../../apps/site/src/telemetry.ts";
import { parseJoinText } from "../service/service.ts";
import { createMcpHandler } from "../../mcp/src/handler.ts";
import { platformHooks } from "../../mcp/src/hooks.ts";
import { MemoryOAuthStore } from "../../mcp/src/store.ts";
import { CHALLENGE, FakeOtp, HASH_KEY, origin, pendingAuthorizationCookie } from "../../mcp/test/harness.ts";

const PROXY_SECRET = "router-telemetry-fallback-secret-0123456789abcdef";
const NOW = Date.UTC(2026, 11, 19, 18, 0, 0);
const NOW_S = Math.floor(NOW / 1000);

describe("Site edge telemetry fallback, landing enrichment, SMS & MCP attribution carry-over", () => {
  test("router /_t and /r/* auto-forward signed telemetry to BACKEND_ORIGIN/internal/gtm/telemetry when no Cloudflare sink is bound", async () => {
    const forwarded: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
    const pending: Promise<unknown>[] = [];
    const ctx: ExecutionContextLike = { waitUntil(p) { pending.push(p); } };
    const env: Env = {
      ASSETS: { fetch: async () => new Response("asset") },
      APP_ID: "love",
      SITE_HOST: "slop.date",
      BACKEND_ORIGIN: "https://api.ntwrk.party",
      PLATFORM_PROXY_SECRET: PROXY_SECRET,
      // Explicitly NO ANALYTICS_ENGINE, NO TELEMETRY_PIPELINE, NO TELEMETRY_SINK_URL (exact prod Pages setup!)
    };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      forwarded.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    // 1. /r/* shortlink preserves UTM params on redirect, sets non-PII tn_attr cookie, and forwards signed telemetry
    const rRes = await handle(
      new Request("https://slop.date/r/nyc-vid-a?utm_source=tiktok&utm_campaign=nyc_love_q4&utm_content=cold_open_cut_a", {
        headers: { "cf-connecting-ip": "198.51.100.55" },
      }),
      env,
      fetchFn,
      () => NOW,
      ctx,
    );
    expect(rRes.status).toBe(302);
    const loc = rRes.headers.get("location")!;
    expect(loc).toContain("ref=nyc-vid-a");
    expect(loc).toContain("utm_source=tiktok");
    expect(loc).toContain("utm_campaign=nyc_love_q4");
    expect(loc).toContain("utm_content=cold_open_cut_a");
    const cookieHeader = rRes.headers.get("set-cookie") ?? "";
    expect(cookieHeader).toContain(`${ATTRIBUTION_COOKIE_NAME}=`);
    const parsedCookie = parseAttributionCookieHeader(cookieHeader.split(";")[0]!);
    expect(parsedCookie).toMatchObject({
      ref: "nyc-vid-a",
      qrCode: "nyc-vid-a",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
    });

    // 2. /_t landing CTA click forwards signed telemetry too
    const tRes = await handle(
      new Request("https://slop.date/_t", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://slop.date",
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": "198.51.100.55",
        },
        body: JSON.stringify({
          event: "cta_open_sms",
          cta: "messages",
          path: "/",
          utmCampaign: "nyc_love_q4",
          utmContent: "cold_open_cut_a",
          ref: "nyc-vid-a",
        }),
      }),
      env,
      fetchFn,
      () => NOW,
      ctx,
    );
    expect(tRes.status).toBe(204);
    await Promise.all(pending);

    expect(forwarded).toHaveLength(2);
    for (const req of forwarded) {
      expect(req.url).toBe("https://api.ntwrk.party/internal/gtm/telemetry");
      expect(req.method).toBe("POST");
      const verified = await verifyProxyHeaders(new Request(req.url, { method: req.method, headers: req.headers }), PROXY_SECRET, NOW_S);
      expect(verified).toEqual({ host: "slop.date", ip: "198.51.100.55" });
      expect(req.body).not.toContain("198.51.100.55");
    }
    expect(JSON.parse(forwarded[0]!.body)).toMatchObject({
      app: "love",
      event: "link_click",
      qrBatch: "nyc-vid-a",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
    });
    expect(JSON.parse(forwarded[1]!.body)).toMatchObject({
      app: "love",
      event: "cta_open_sms",
      cta: "messages",
      utmCampaign: "nyc_love_q4",
    });
  });

  test("landing link enrichment + SMS join routing/parsing preserve referral & campaign codes without corrupting name/age", () => {
    const base = landingLinks("Love", { textLine: "+18087881821" });
    // Without referral/campaign codes, links remain byte-for-byte identical
    expect(enrichLandingLinks(base, { landingPath: "/" })).toBe(base);

    const attr = {
      qrBatch: "nyc-vid-a",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
    };
    const siteTag = encodeLandingRefTag(attr);
    const platformTag = encodeCompactRefTag(attr);
    expect(siteTag).toBe(platformTag);
    expect(siteTag).toBe("q=nyc-vid-a;c=nyc_love_q4;s=tiktok;v=cold_open_cut_a");

    const enriched = enrichLandingLinks(base, attr);
    expect(enriched.joinMessage).toBe(`join slop [ref:${siteTag}]`);
    expect(enriched.messagesHref).toBe(`sms:+18087881821?body=${encodeURIComponent(enriched.joinMessage)}`);
    expect(enriched.prompt).toContain(`(ref: ${siteTag})`);

    // Shared SMS keyword routing still maps to "love"
    expect(keywordApp(enriched.joinMessage)).toBe("love");

    // extractSmsAttribution decodes structured attribution & strips the tag cleanly
    const extracted = extractSmsAttribution(enriched.joinMessage);
    expect(extracted.cleanedText).toBe("join slop");
    expect(extracted.attribution).toMatchObject({
      entrySurface: "sms",
      qrCode: "nyc-vid-a",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
    });

    // parseJoinText never misreads [ref:...] as first name or city
    expect(parseJoinText(`Maya, 27, NYC [ref:${siteTag}]`, ["slop", "love"], true, 20261219)).toEqual({
      name: "Maya",
      age: 27,
      homeCity: "nyc",
    });

    // Sentence punctuation typed after the tag still extracts and routes
    for (const punct of [".", "!", ",", ":", ";", "…", ")", '."' , ".:"]) {
      const punctuated = extractSmsAttribution(`join slop [ref:${siteTag}]${punct}`);
      expect(punctuated.cleanedText).toBe("join slop");
      expect(punctuated.attribution).toMatchObject({ entrySurface: "sms", qrCode: "nyc-vid-a" });
      expect(keywordApp(`join slop [ref:${siteTag}]${punct}`)).toBe("love");
    }

    // A standalone tag wrapped in a matched quote pair still extracts/routes,
    // and never becomes a pending profile draft
    for (const quoted of [
      `"[ref:${siteTag}]."`, `"[ref:${siteTag}]".`, `'[ref:${siteTag}].'`,
      `\u201c[ref:${siteTag}].\u201d`, `\u2018[ref:${siteTag}].\u2019`,
      `"(ref: ${siteTag})."`,
    ]) {
      const msg = `join slop ${quoted}`;
      const q = extractSmsAttribution(msg);
      expect(q.cleanedText).toBe("join slop");
      expect(q.attribution).toMatchObject({ entrySurface: "sms", qrCode: "nyc-vid-a" });
      expect(keywordApp(msg)).toBe("love");
      expect(parseJoinWithDraft(msg)).toBeUndefined();
    }

    // Tag prefix case does not matter; payload case is preserved
    for (const cased of [`[REF:${siteTag}]`, `(Ref: ${siteTag})`]) {
      const msg = `join slop ${cased}`;
      const c = extractSmsAttribution(msg);
      expect(c.cleanedText).toBe("join slop");
      expect(c.attribution).toMatchObject({ entrySurface: "sms", qrCode: "nyc-vid-a" });
      expect(keywordApp(msg)).toBe("love");
    }

    // Rejects PII inside compact ref tags
    expect(decodeCompactRefTag("user@example.com")).toBeUndefined();
    expect(decodeCompactRefTag("2125550199")).toBeUndefined();
  });

  test("MCP OAuth browser signup carries non-PII tn_attr cookie into joinSignup with entrySurface=mcp_oauth and clears cookie for underage", async () => {
    const capturedAttribution: JoinAttributionContext[] = [];
    const clock = { t: NOW };
    const now = () => clock.t;
    const people = new MemoryPeopleStore();
    const provider = new FakeOtp();
    const otp = new OtpService(people, provider, { hashKey: HASH_KEY, now });
    const accounts = new Accounts(people, {
      hashKey: HASH_KEY,
      now,
      apps: id => (APPS as Record<string, AppInfo>)[id]!,
      hooks: {
        onJoinAttribution: ctx => {
          capturedAttribution.push(ctx);
        },
      },
    });
    const sessions = new SessionService(people, {
      secret: "test-session-secret",
      phoneHash: e164 => accounts.phoneHash(e164),
      now,
    });
    const handler = createMcpHandler({
      platform: platformHooks({
        store: people,
        otp,
        accounts,
        sessions,
        app: id => (APPS as Record<string, AppInfo | undefined>)[id],
        cookieName: id => `sid_${id}`,
      }),
      store: new MemoryOAuthStore(),
      now,
      minOtpStartMs: 0,
    });
    const mcpFetch = async (req: Request) => (await handler.fetch(req)) ?? new Response("not mine", { status: 418 });

    const domain = "slop.date";
    const redirect = "https://client.example/callback";
    const regRes = await mcpFetch(new Request(`${origin(domain)}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test Assistant",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
      }),
    }));
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as { client_id: string };

    const attrCookie = encodeAttributionCookieValue({
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
      qrBatch: "nyc-vid-a",
    })!;

    async function runBrowserSignup(phone: string, birthdate: string) {
      const q = new URLSearchParams({
        response_type: "code",
        client_id: regBody.client_id,
        redirect_uri: redirect,
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        state: `st-${phone.slice(-4)}`,
        scope: "membership:read profile:write",
        resource: `https://${domain}/mcp`,
      });
      const start = await mcpFetch(new Request(`${origin(domain)}/oauth/authorize?${q}`));
      expect(start.status).toBe(200);
      const firstHtml = await start.text();
      const rid = /name="rid" value="([^"]+)"/.exec(firstHtml)?.[1]!;
      const browser = pendingAuthorizationCookie(start)!;
      const cookies = new Map<string, string>([
        [browser.slice(0, browser.indexOf("=")), browser.slice(browser.indexOf("=") + 1)],
        [ATTRIBUTION_COOKIE_NAME, attrCookie],
      ]);
      const post = async (path: string, form: Record<string, string>) => {
        const res = await mcpFetch(new Request(`${origin(domain)}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: origin(domain),
            cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          },
          body: new URLSearchParams({ rid, ...form }).toString(),
        }));
        for (const raw of res.headers.getSetCookie()) {
          const pair = raw.split(";")[0]!;
          const eq = pair.indexOf("=");
          if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        return res;
      };

      clock.t += 31_000;
      expect((await post("/oauth/authorize/phone", { phone })).status).toBe(200);
      const code = provider.last(phone)!;
      expect(code).toBeTruthy();
      expect((await post("/oauth/authorize/code", { code })).status).toBe(200);
      const opened = await post("/oauth/authorize/signup", { decision: "open" });
      expect(opened.status).toBe(200);
      const formHtml = await opened.text();
      const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(formHtml)?.[1] ?? "";
      return post("/oauth/authorize/signup", {
        decision: "join",
        signupView: field("signupView"),
        consentVersion: field("consentVersion"),
        smsConsent: "yes",
        firstName: "Maya",
        birthdate,
        homeCity: "nyc",
      });
    }

    // 1. Underage signup on love MUST NOT record attribution and MUST clear the tn_attr cookie!
    const underage = await runBrowserSignup("+12125550170", "2014-05-12");
    expect(underage.status).toBe(400);
    expect(capturedAttribution).toHaveLength(0);
    expect(underage.headers.getSetCookie().some(c => c.startsWith(`${ATTRIBUTION_COOKIE_NAME}=;`) && c.includes("Max-Age=0"))).toBe(true);

    // 2. Adult signup records attribution with entrySurface=mcp_oauth!
    const joined = await runBrowserSignup("+12125550171", "1998-05-12");
    expect(joined.status).toBe(200);
    expect(await joined.text()).toContain("Signup confirmed.");
    expect(capturedAttribution).toHaveLength(1);
    expect(capturedAttribution[0]!.isAdultVerified).toBe(true);
    expect(capturedAttribution[0]!.attribution).toMatchObject({
      entrySurface: "mcp_oauth",
      utmSource: "tiktok",
      utmCampaign: "nyc_love_q4",
      utmContent: "cold_open_cut_a",
      qrBatch: "nyc-vid-a",
      qrCode: "nyc-vid-a",
    });
  });

  test("golden cross-contract crypto & HMAC vectors match AutoGTM byte-for-byte", () => {
    const hmacKey = "shared-suppression-hmac-key-0123456789abcdef0123456789";
    const bridgeSecret = "gtm-bridge-test-secret-0123456789abcdef0123456789";

    expect(bridgeCanonicalContact("phone", "+1 (212) 555-0199")).toBe("phone:12125550199");
    expect(bridgeCanonicalContact("email", "OptOut.User+promo@googlemail.com")).toBe("email:optoutuser@gmail.com");

    expect(bridgeContactDigest("phone", "+1 (212) 555-0199")?.digest).toBe(
      "c20eb558d2c3bcebbaadb47e2753b8c0d10495cd8b94023496729e06b7b52df0",
    );
    expect(bridgeContactDigest("email", "OptOut.User+promo@googlemail.com")?.digest).toBe(
      "80fb20b24002222d9cc3b4c8d9cb4d100896201a43a155e360573cba1a8561ff",
    );
    expect(bridgeContactDigest("phone", "+1 (212) 555-0199", hmacKey)?.digest).toBe(
      "6f772d951315e595e1c5d8d5e0d7bede08148d4d0d4ddd2fec0890dd0ae8a31a",
    );
    expect(bridgeContactDigest("email", "OptOut.User+promo@googlemail.com", hmacKey)?.digest).toBe(
      "744db0750573825157cc0fd39df418a2ec339957f3aa163296e138715f024a01",
    );

    const path = `${GTM_BRIDGE_PATHS.supplyDeficits}?city=nyc`;
    const headers = signGtmBridgeHeaders(bridgeSecret, {
      method: "GET",
      path,
      id: "req-1",
      body: "",
      nowS: NOW_S,
    });
    expect(headers[GTM_BRIDGE_HEADERS.sig]).toBe(
      "52dbafb874bd57fc2d53022583b9711a5a89f4ec6df0dcf6c729ff55a043e2cc",
    );
    expect(verifyGtmBridgeAuth(bridgeSecret, {
      method: "GET",
      path,
      headers: new Headers(headers),
      body: "",
      nowS: NOW_S,
    })).toEqual({ ok: true, mode: "hmac", id: "req-1" });
  });

  test("ExternalProspectCache permanent STOP tombstones are never downgraded to expiring (#3222)", () => {
    const cache = new ExternalProspectCache("prospect-hmac-secret-0123456789abcdef");
    const dedupeHash = "a".repeat(64);
    const phoneHash = "b".repeat(64);
    cache.purgeWithSuppression(dedupeHash, "stopped", NOW, true, { phoneHash, city: "nyc" });
    // Attempting to overwrite with a non-permanent expiry cooldown MUST NOT downgrade permanence!
    const after = cache.purgeWithSuppression(dedupeHash, "expired", NOW + 1000, false, { phoneHash, city: "nyc" });
    expect(after?.permanent).toBe(true);
    expect(after?.reason).toBe("stopped");
    expect(cache.isSuppressed(dedupeHash, phoneHash, NOW + 365 * 86_400_000)).toBe(true);

    // Snapshot reload with permanent followed by non-permanent entry also preserves permanent=true
    const reloaded = ExternalProspectCache.fromSnapshot(
      {
        prospects: [],
        personaLocks: {},
        tombstones: [
          { dedupeHash, phoneHash, city: "nyc", reason: "stopped", suppressedAtMs: NOW, permanent: true },
          { dedupeHash, phoneHash, city: "nyc", reason: "expired", suppressedAtMs: NOW + 1000, suppressUntilMs: NOW + 5000, permanent: false },
        ],
      },
      "prospect-hmac-secret-0123456789abcdef",
      { nowMs: NOW + 2000 },
    );
    expect(reloaded.isSuppressed(dedupeHash, phoneHash, NOW + 365 * 86_400_000)).toBe(true);
  });
});
