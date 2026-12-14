import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
import {
  BUILTIN_TWIN_REWRITE_RULES,
  createTwinFetch,
  rewriteUrlToTwin,
  TwinExternalLeakError,
} from "../src/twin-fetch.ts";
import { configureTwilioVerify, getLastTwilioOtp } from "../src/services/twilio.ts";

const TWILIO_TEST_BASIC = `Basic ${Buffer.from("AC_PARITY_01:parity-secret-token").toString("base64")}`;

interface RuleProbe {
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

const RULE_PROBES: Readonly<Record<string, RuleProbe>> = {
  llm_surplus: {
    url: "https://api.surplusintelligence.ai/v1/chat/completions",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer twin-key" },
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "Ping" }] }),
  },
  llm_openai: {
    url: "https://api.openai.com/v1/chat/completions",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer twin-key" },
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "Ping" }] }),
  },
  cloudflare_workers_ai: {
    url: "https://api.cloudflare.com/client/v4/accounts/acct_twin/ai/run/@cf/cloudflare/clef-flash",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer twin-cf" },
    body: JSON.stringify({ image: "https://127.0.0.1/photo.jpg" }),
  },
  cloudflare_turnstile: {
    url: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: "twin-turnstile-secret", response: "valid_turnstile_token", hostname: "ntwrk.party" }),
  },
  cloudflare_r2: {
    url: "https://acct123.r2.cloudflarestorage.com/photos?list-type=2",
    method: "GET",
  },
  cloudflare_access: {
    url: "https://ntwrk.cloudflareaccess.com/cdn-cgi/access/certs",
    method: "GET",
  },
  google_places: {
    url: "https://places.googleapis.com/v1/places:searchNearby",
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": "twin-key",
      "x-goog-fieldmask": "places.id,places.displayName,places.businessStatus",
    },
    body: JSON.stringify({
      includedTypes: ["cafe", "coffee_shop"],
      maxResultCount: 5,
      locationRestriction: { circle: { center: { latitude: 40.7284, longitude: -74.0001 }, radius: 5000 } },
    }),
  },
  yelp_fusion: {
    url: "https://api.yelp.com/v3/businesses/search?latitude=40.7284&longitude=-74.0001&limit=5",
    method: "GET",
  },
  twilio_verify: {
    url: "https://verify.twilio.com/v2/Services/VA_PARITY_01/Verifications",
    method: "POST",
    headers: {
      authorization: TWILIO_TEST_BASIC,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: "+12125550177", Channel: "sms" }).toString(),
  },
  twilio_lookup: {
    url: "https://lookups.twilio.com/v2/PhoneNumbers/%2B12125550177",
    method: "GET",
  },
  twilio_rest: {
    url: "https://api.twilio.com/2010-04-01/Accounts/ACmock/Messages.json",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: "+12125550177", From: "+14155550100", Body: "Twin parity SMS" }).toString(),
  },
  blooio_v4: {
    url: "https://api.blooio.com/v4/me",
    method: "GET",
    headers: { authorization: "Bearer blooio-twin" },
  },
  blooio_v1: {
    url: "https://backend.blooio.com/v1/api/send-message",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer blooio-twin" },
    body: JSON.stringify({ to: "+12125550177", text: "Twin parity Blooio v1" }),
  },
  resend: {
    url: "https://api.resend.com/emails",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer re_twin" },
    body: JSON.stringify({ from: "hi@ntwrk.local", to: ["member@ntwrk.local"], subject: "Parity", text: "Hello" }),
  },
  sendgrid: {
    url: "https://api.sendgrid.com/v3/mail/send",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sg_twin" },
    body: JSON.stringify({
      from: { email: "hi@ntwrk.local" },
      personalizations: [{ to: [{ email: "member@ntwrk.local" }] }],
      subject: "Parity",
      content: [{ type: "text/plain", value: "Hello" }],
    }),
  },
  postmark: {
    url: "https://api.postmarkapp.com/email",
    method: "POST",
    headers: { "content-type": "application/json", "x-postmark-server-token": "pm_twin" },
    body: JSON.stringify({ From: "hi@ntwrk.local", To: "member@ntwrk.local", Subject: "Parity", TextBody: "Hello" }),
  },
  agentmail: {
    url: "https://api.agentmail.to/v0/inboxes/ops/messages",
    method: "GET",
  },
  gmail_web: {
    url: "https://mail.google.com/mail/u/0/",
    method: "GET",
  },
  stripe: {
    url: "https://api.stripe.com/v1/balance",
    method: "GET",
  },
  tremendous: {
    url: "https://api.tremendous.com/api/v2/orders",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reward: { value: { denomination: 25, currency_code: "USD" } } }),
  },
  apollo: {
    url: "https://api.apollo.io/v1/mixed_people/search",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ person_locations: ["New York, NY"], per_page: 2 }),
  },
  dub: {
    url: "https://api.dub.co/links",
    method: "GET",
  },
  rentahuman: {
    url: "https://rentahuman.ai/api/mcp",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  },
  printful: {
    url: "https://api.printful.com/orders",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipient: { name: "Ops NYC" }, items: [{ quantity: 100 }] }),
  },
  fourover: {
    url: "https://api.4over.com/orders",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quantity: 500, product: "postcards" }),
  },
  lob: {
    url: "https://api.lob.com/v1/postcards",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ description: "NYC parity mailer" }),
  },
  elevenlabs: {
    url: "https://api.elevenlabs.io/v1/voices",
    method: "GET",
  },
  hedra: {
    url: "https://api.hedra.com/web-app/public/generations",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "NYC street clip" }),
  },
  kling: {
    url: "https://api.klingai.com/v1/videos/text2video",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "West Village coffee salon" }),
  },
  work_comms_daily: {
    url: "https://api.daily.co/v1/rooms",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer daily-twin-key" },
    body: JSON.stringify({ name: "peon-parity-room", privacy: "private" }),
  },
  eliza_cloud: {
    url: "https://cloud-staging.eliza.app/authorize?challenge=abc&state=st1&networkSite=http://127.0.0.1:5103",
    method: "GET",
  },
  social_x: {
    url: "https://api.x.com/2/tweets/search/recent?query=nyc",
    method: "GET",
  },
  social_instagram: {
    url: "https://graph.instagram.com/v21.0/ig_acct_1/media",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ caption: "NYC local salon" }),
  },
  social_tiktok: {
    url: "https://open.tiktokapis.com/v2/post/publish/video/init",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ post_info: { title: "NYC street clip" } }),
  },
  social_reddit_oauth: {
    url: "https://oauth.reddit.com/api/submit",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sr: "nycmeetups", title: "Sunday coffee walk", text: "Meet at Bryant Park" }),
  },
  social_linkedin: {
    url: "https://api.linkedin.com/v2/me",
    method: "GET",
  },
  web_linkedin: {
    url: "https://www.linkedin.com/people",
    method: "GET",
  },
  social_discord: {
    url: "https://discord.com/api/v10/users/@me/channels",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipient_id: "user_123" }),
  },
  social_youtube_api: {
    url: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ snippet: { title: "NYC Short" }, status: { privacyStatus: "public" } }),
  },
  ads_meta: {
    url: "https://graph.facebook.com/v21.0/act_123/insights",
    method: "GET",
  },
  ads_google: {
    url: "https://googleads.googleapis.com/v18/customers/123/googleAds:search",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "SELECT campaign.id FROM campaign" }),
  },
  ads_tiktok: {
    url: "https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/",
    method: "GET",
  },
  ads_reddit: {
    url: "https://ads-api.reddit.com/api/v3/ad_accounts/act_parity/campaigns",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer reddit-ads-twin" },
    body: JSON.stringify({ data: { name: "Parity Reddit Ad", daily_budget_cents: 2500 } }),
  },
  ads_x: {
    url: "https://ads-api.x.com/12/accounts/act_parity/campaigns",
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer x-ads-twin" },
    body: JSON.stringify({ name: "Parity X Ad", daily_budget_cents: 2500 }),
  },
  ats_greenhouse: {
    url: "https://boards-api.greenhouse.io/v1/boards/helios/jobs",
    method: "GET",
  },
  ats_lever: {
    url: "https://api.lever.co/v0/postings/foundry",
    method: "GET",
  },
  ats_ashby: {
    url: "https://api.ashbyhq.com/posting-api/job-board/ramp",
    method: "GET",
  },
  jobs_adzuna: {
    url: "https://api.adzuna.com/v1/api/jobs/us/search/1?what=engineer&where=new+york",
    method: "GET",
  },
  exchange_taskrabbit: {
    url: "https://partner-api.taskrabbit.com/v1/taskers?city=nyc",
    method: "GET",
  },
  exchange_thumbtack: {
    url: "https://pro-api.thumbtack.com/v1/pros?city=nyc",
    method: "GET",
  },
  yelp_mcp: {
    url: "https://mcp.yelp.com/mcp",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "yelp_venue_tiebreak", arguments: { venueId: "v_1" } } }),
  },
  indeed_mcp: {
    url: "https://mcp.indeed.com/mcp",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_jobs", arguments: { city: "nyc", keywords: "engineer" } } }),
  },
  osm_tiles: {
    url: "https://tile.openstreetmap.org/12/1205/1539.png",
    method: "GET",
  },
  webhooks_slack: {
    url: "https://hooks.slack.com/services/T000/B000/TWINSECRET",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Twin parity Slack alert" }),
  },
  meetup_graphql: {
    url: "https://api.meetup.com/gql",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "query { keywordSearch { edges { node { result { id } } } } }", variables: { filter: { city: "nyc" } } }),
  },
  luma_api: {
    url: "https://public-api.luma.com/v1/calendar/list-events?city=nyc",
    method: "GET",
  },
  luma_web: {
    url: "https://lu.ma/nyc",
    method: "GET",
  },
  eventbrite_api: {
    url: "https://www.eventbriteapi.com/v3/organizations/org_nyc/events/",
    method: "GET",
  },
  eventbrite_web: {
    url: "https://www.eventbrite.com/d/ny--new-york/events/",
    method: "GET",
  },
  partiful_web: {
    url: "https://partiful.com/e/nyc-supper-1",
    method: "GET",
  },
  nyc_parks_feed: {
    url: "https://data.cityofnewyork.us/resource/w3wp-dpdi.json?$limit=5",
    method: "GET",
  },
  nyc_opendata: {
    url: "https://data.cityofnewyork.us/resource/43nn-pn8j.json?$limit=5",
    method: "GET",
  },
  nys_sla: {
    url: "https://data.ny.gov/resource/hrvs-fxs2.json?$limit=5",
    method: "GET",
  },
  sf_opendata: {
    url: "https://data.sfgov.org/resource/g8m3-pdis.json?$limit=5",
    method: "GET",
  },
  la_opendata: {
    url: "https://data.lacity.org/resource/6rrh-rzua.json?$limit=5",
    method: "GET",
  },
  chicago_opendata: {
    url: "https://data.cityofchicago.org/resource/r5kz-chrr.json?$limit=5",
    method: "GET",
  },
  austin_opendata: {
    url: "https://data.austintexas.gov/resource/ecmv-9xxi.json?$limit=5",
    method: "GET",
  },
  miami_opendata: {
    url: "https://opendata.miamidade.gov/resource/events.json?$limit=5",
    method: "GET",
  },
  runway: {
    url: "https://api.dev.runwayml.com/v1/image_to_video",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ promptText: "probe clip" }),
  },
  heygen: {
    url: "https://api.heygen.com/v2/video/generate",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "probe avatar" }),
  },
  discovery_hn: {
    url: "https://hn.algolia.com/api/v1/search?query=nyc",
    method: "GET",
  },
  discovery_github: {
    url: "https://api.github.com/search/users?q=location:NYC",
    method: "GET",
  },
  discovery_arxiv: {
    url: "https://export.arxiv.org/api/query?search_query=cs.AI",
    method: "GET",
  },
  discovery_reddit: {
    url: "https://www.reddit.com/r/nycmeetups/new.json?limit=3",
    method: "GET",
  },
  discovery_youtube_rss: {
    url: "https://www.youtube.com/feeds/videos.xml?channel_id=UCmockstreet01",
    method: "GET",
  },
  discovery_openalex: {
    url: "https://api.openalex.org/authors?search=distributed",
    method: "GET",
  },
  discovery_sec: {
    url: "https://efts.sec.gov/LATEST/search-index?q=nyc",
    method: "GET",
  },
  discovery_propublica: {
    url: "https://projects.propublica.org/nonprofits/api/v2/search.json?q=arts",
    method: "GET",
  },
  discovery_clinicaltrials: {
    url: "https://clinicaltrials.gov/api/v2/studies?query.term=longevity",
    method: "GET",
  },
  exchange_craigslist: {
    url: "https://newyork.craigslist.org/",
    method: "GET",
  },
  exchange_streeteasy: {
    url: "https://streeteasy.com/",
    method: "GET",
  },
  exchange_zillow: {
    url: "https://www.zillow.com/",
    method: "GET",
  },
  exchange_spareroom: {
    url: "https://www.spareroom.com/",
    method: "GET",
  },
  exchange_offerup: {
    url: "https://offerup.com/",
    method: "GET",
  },
  exchange_peerspace: {
    url: "https://www.peerspace.com/",
    method: "GET",
  },
  exchange_listingsproject: {
    url: "https://www.listingsproject.com/",
    method: "GET",
  },
  exchange_furnishedfinder: {
    url: "https://www.furnishedfinder.com/",
    method: "GET",
  },
  exchange_leasebreak: {
    url: "https://www.leasebreak.com/",
    method: "GET",
  },
  exchange_hotpads: {
    url: "https://hotpads.com/new-york-ny/apartments-for-rent",
    method: "GET",
  },
  exchange_fb_marketplace: {
    url: "https://www.facebook.com/marketplace/nyc/propertyrentals",
    method: "GET",
  },
  dating_hinge: {
    url: "https://prod-api.hinge.co/v1/profiles?city=nyc",
    method: "GET",
  },
  dating_bumble: {
    url: "https://api.bumble.com/v1/recs?city=nyc",
    method: "GET",
  },
  dating_tinder: {
    url: "https://api.tinder.com/v1/recs?city=nyc",
    method: "GET",
  },
  jobs_wellfound: {
    url: "https://api.wellfound.com/graphql",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "query { jobs { id } }", variables: { city: "nyc" } }),
  },
  jobs_yc_workatastartup: {
    url: "https://www.workatastartup.com/jobs?city=nyc",
    method: "GET",
  },
  jobs_yc: {
    url: "https://www.ycombinator.com/cofounder-matching?city=nyc",
    method: "GET",
  },
  exchange_upwork: {
    url: "https://www.upwork.com/nx/search/jobs/?city=nyc",
    method: "GET",
  },
  exchange_contra: {
    url: "https://contra.com/discover?city=nyc",
    method: "GET",
  },
  corp_video_avatar: {
    url: "https://api.simli.ai/sessions",
    method: "GET",
  },
  corp_sponsorship: {
    url: "https://sponsorship.corp.thenetwork.local/cohorts",
    method: "GET",
  },
  corp_compute_pool: {
    url: "https://compute-pool.corp.thenetwork.local/batches",
    method: "GET",
  },
  corp_missions: {
    url: "https://missions.corp.thenetwork.local/campaigns",
    method: "GET",
  },
  corp_evolution: {
    url: "https://evolution.corp.thenetwork.local/proposals",
    method: "GET",
  },
  corp_treasury: {
    url: "https://api.mercury.com/accounts",
    method: "GET",
  },
  corp_demand_exchange: {
    url: "https://demand-exchange.corp.thenetwork.local/calibration",
    method: "GET",
  },
  corp_channels_whatsapp: {
    url: "https://graph.facebook.com/v21.0/10001/messages",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: "+12125550199", type: "template", templateName: "welcome_v1" }),
  },
  corp_channels_telegram: {
    url: "https://api.telegram.org/bot123:abc/sendMessage",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: "tg_user_1", text: "Hello from Telegram twin" }),
  },
  corp_channels: {
    url: "https://channels.corp.thenetwork.local/messages",
    method: "GET",
  },
  corp_gpu: {
    url: "https://api.runpod.ai/jobs",
    method: "GET",
  },
  corp_github: {
    url: "https://api.github.com/repos/thenetwork/core/pulls",
    method: "GET",
  },
};

describe("BUILTIN_TWIN_REWRITE_RULES exhaustive route-parity contract", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  let twinFetch: typeof fetch;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 707 });
    twinFetch = createTwinFetch({ mockBaseUrl: mock.url, strict: true, env: { NODE_ENV: "test" } });
  });

  afterAll(async () => {
    await mock?.stop(true);
  });

  beforeEach(async () => {
    const res = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(res.ok).toBe(true);
  });

  it("covers 100% of BUILTIN_TWIN_REWRITE_RULES with zero HTTP 404 and zero HTTP 405 responses", async () => {
    configureTwilioVerify(mock.registry.session("default"), {
      accountSid: "AC_PARITY_01",
      authToken: "parity-secret-token",
      serviceSid: "VA_PARITY_01",
    });
    const ruleIds = BUILTIN_TWIN_REWRITE_RULES.map((r) => r.id);
    const probeIds = Object.keys(RULE_PROBES);

    // Ensure every single rule in BUILTIN_TWIN_REWRITE_RULES has an explicit live probe
    expect(new Set(probeIds)).toEqual(new Set(ruleIds));

    const failures: string[] = [];
    for (const rule of BUILTIN_TWIN_REWRITE_RULES) {
      const probe = RULE_PROBES[rule.id]!;
      const hit = rewriteUrlToTwin(probe.url, mock.url);
      if (!hit || hit.ruleId !== rule.id) {
        failures.push(`${rule.id}: rewrite mismatch (got ${hit?.ruleId ?? "null"}) for ${probe.url}`);
        continue;
      }

      const res = await twinFetch(probe.url, {
        method: probe.method ?? "GET",
        headers: probe.headers,
        body: probe.body,
      });

      if (res.status === 404 || res.status === 405 || res.status >= 500) {
        const errBody = (await res.text()).slice(0, 200);
        failures.push(`${rule.id}: HTTP ${res.status} on ${probe.method ?? "GET"} ${probe.url} -> ${hit.rewrittenUrl} (${errBody})`);
      }
    }

    expect(failures).toEqual([]);
  });

  it("serves only the requested Partiful event through its slug and local detail links", async () => {
    const response = await twinFetch("https://partiful.com/e/nyc-vinyl-tea-2");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-event-id="evt_nyc_partiful_02"');
    const directory = await (await twinFetch("https://partiful.com/")).text();
    const ids = Array.from(directory.matchAll(/data-event-id="([^"]+)"/g), match => match[1]);
    expect(ids).toContain("evt_nyc_partiful_02");
    for (const id of ids) {
      const detail = await fetch(`${mock.url}/web/partiful/events/${id}`);
      expect(detail.status).toBe(200);
      expect(await detail.text()).toContain(`data-event-id="${id}"`);
    }
    for (const slug of ["unlisted-supper", "evt_nyc_luma_01"]) {
      const unknown = await twinFetch(`https://partiful.com/e/${slug}`);
      expect(unknown.status).toBe(404);
      expect(await unknown.text()).not.toContain("application/ld+json");
    }
  });

  it("supports both Luma v1 calendar list-events and Luma public/v1/event/create through twinFetch", async () => {
    const listRes = await twinFetch("https://public-api.luma.com/v1/calendar/list-events?city=nyc");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { entries: unknown[] };
    expect(listJson.entries.length).toBeGreaterThan(0);

    const createRes = await twinFetch("https://public-api.luma.com/public/v1/event/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Parity Luma Salon" }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { api_id: string; name: string };
    expect(created.api_id).toBeTruthy();
    expect(created.name).toBe("Parity Luma Salon");

    // Also verify direct /ops/luma/v1/calendar/list-events delegates cleanly
    const directOpsRes = await fetch(`${mock.url}/ops/luma/v1/calendar/list-events?city=nyc`);
    expect(directOpsRes.status).toBe(200);
    const directOpsJson = (await directOpsRes.json()) as { entries: unknown[] };
    expect(directOpsJson.entries.length).toBeGreaterThan(0);
  });

  it.each([
    {
      url: "https://api.twilio.com/2010-04-01/Accounts/AC_PARITY_01.json",
      expected: { sid: "AC_PARITY_01", status: "active" },
    },
    {
      url: "https://verify.twilio.com/v2/Services/VA_PARITY_01",
      expected: { sid: "VA_PARITY_01", account_sid: "AC_PARITY_01" },
    },
  ])("reads the Twilio preflight binding at $url without changing a pending OTP", async ({ url, expected }) => {
    const state = mock.registry.session("default");
    configureTwilioVerify(state, {
      accountSid: "AC_PARITY_01",
      authToken: "parity-secret-token",
      serviceSid: "VA_PARITY_01",
    });
    const start = await twinFetch("https://verify.twilio.com/v2/Services/VA_PARITY_01/Verifications", {
      method: "POST",
      headers: { authorization: TWILIO_TEST_BASIC },
      body: new URLSearchParams({ To: "+12125550188", Channel: "sms" }),
    });
    expect(start.status).toBe(201);
    const pending = structuredClone(state.twilioVerify.records);
    expect(pending).toMatchObject([{ status: "pending", attempts: 0 }]);
    const read = (target: string, authorization: string, session = "default") =>
      twinFetch(target, { redirect: "error", headers: { authorization, "x-mock-session": session } });
    const response = await read(url, TWILIO_TEST_BASIC);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    expect((await read(url.replace(expected.sid, `${expected.sid}_OTHER`), TWILIO_TEST_BASIC)).status).toBe(404);
    expect((await twinFetch(url, { redirect: "error" })).status).toBe(401);
    expect((await read(url, TWILIO_TEST_BASIC, "unconfigured")).status).toBe(401);
    for (const pair of ["AC_OTHER:parity-secret-token", "AC_PARITY_01:wrong"]) {
      expect((await read(url, `Basic ${Buffer.from(pair).toString("base64")}`)).status).toBe(401);
    }
    expect(state.twilioVerify.records).toEqual(pending);
  });

  it("implements Twilio Verify v2 OTP lifecycle (201 create, /_mock/state/twilio OTP read, 5-attempt cap, 10m SimClock TTL)", async () => {
    const serviceSid = "VA_VERIFY_TEST_01";
    configureTwilioVerify(mock.registry.session("default"), {
      accountSid: "AC_PARITY_01",
      authToken: "parity-secret-token",
      serviceSid,
      rejectCustomFriendlyName: true,
    });
    const phone = "+12125550188";
    const verifyHeaders = {
      authorization: TWILIO_TEST_BASIC,
      "content-type": "application/x-www-form-urlencoded",
    };

    const unauthRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
    });
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.json()).toMatchObject({ code: 20003, status: 401 });

    const badCtRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: { authorization: TWILIO_TEST_BASIC, "content-type": "application/json" },
      body: JSON.stringify({ To: phone, Channel: "sms" }),
    });
    expect(badCtRes.status).toBe(400);
    expect(await badCtRes.json()).toMatchObject({ code: 20001, status: 400 });

    const badServiceRes = await twinFetch(`https://verify.twilio.com/v2/Services/INVALID_SID/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
    });
    expect(badServiceRes.status).toBe(404);
    expect(await badServiceRes.json()).toMatchObject({ code: 20404, status: 404 });

    const wrongServiceRes = await twinFetch(`https://verify.twilio.com/v2/Services/VA_OTHER_99/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
    });
    expect(wrongServiceRes.status).toBe(404);
    expect(await wrongServiceRes.json()).toMatchObject({ code: 20404, status: 404 });

    const customNameRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Channel: "sms", CustomFriendlyName: "ntwrk" }).toString(),
    });
    expect(customNameRes.status).toBe(403);
    expect(await customNameRes.json()).toMatchObject({ code: 60204, status: 403 });

    configureTwilioVerify(mock.registry.session("default"), { rejectCustomFriendlyName: false });

    const startRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
    });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as { sid: string; status: string; valid: boolean };
    expect(started.sid).toMatch(/^VE\d+$/);
    expect(started.status).toBe("pending");
    expect(started.valid).toBe(false);

    const otpRec = getLastTwilioOtp(mock.registry.session("default"), phone);
    expect(otpRec).toBeDefined();
    expect(otpRec!.code).toMatch(/^\d{6}$/);
    expect(mock.registry.session("default").twilioVerify.records.length).toBeGreaterThan(0);

    const stateRes = await fetch(`${mock.url}/_mock/state/twilio`);
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as { messages: Array<{ sid: string; otp_code?: string; kind?: string }> };
    const mirrored = stateJson.messages.find((m) => m.sid === started.sid);
    expect(mirrored?.kind).toBe("verify_otp");
    expect(mirrored?.otp_code).toBe(otpRec!.code);

    const badRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Code: "000000" }).toString(),
    });
    expect(badRes.status).toBe(200);
    expect(await badRes.json()).toMatchObject({ status: "pending", valid: false });

    clock.advance(31_000);
    const resent = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phone, Channel: "sms" }).toString(),
    });
    expect(resent.status).toBe(201);
    expect(await resent.json()).toMatchObject({
      sid: started.sid,
      send_code_attempts: [{ channel: "sms" }, { channel: "sms" }],
    });

    const mismatch = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ VerificationSid: started.sid, To: "+12125550187", Code: otpRec!.code }),
    });
    expect(mismatch.status).toBe(404);
    expect(await mismatch.json()).toMatchObject({ code: 20404 });

    const goodRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ VerificationSid: started.sid, To: phone, Code: otpRec!.code }),
    });
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toMatchObject({ status: "approved", valid: true });

    const replay = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ VerificationSid: started.sid, Code: otpRec!.code }).toString(),
    });
    expect(replay.status).toBe(404);

    const phoneCap = "+12125550189";
    const capStart = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phoneCap, Channel: "sms" }).toString(),
    });
    expect(capStart.status).toBe(201);
    for (let i = 0; i < 5; i++) {
      const attempt = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
        method: "POST",
        headers: verifyHeaders,
        body: new URLSearchParams({ To: phoneCap, Code: "999999" }).toString(),
      });
      expect(attempt.status).toBe(200);
    }
    const sixth = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phoneCap, Code: "999999" }).toString(),
    });
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toMatchObject({ code: 60202 });

    const phoneTtl = "+12125550190";
    const ttlStart = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phoneTtl, Channel: "sms" }).toString(),
    });
    expect(ttlStart.status).toBe(201);
    const ttlOtp = getLastTwilioOtp(mock.registry.session("default"), phoneTtl)!;
    clock.advance(10 * 60_000);
    const expiredCheck = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
      method: "POST",
      headers: verifyHeaders,
      body: new URLSearchParams({ To: phoneTtl, Code: ttlOtp.code }).toString(),
    });
    expect(expiredCheck.status).toBe(404);
    expect(await expiredCheck.json()).toMatchObject({ code: 20404 });
  });

  it("blocks unmapped external hosts in strict mode with TwinExternalLeakError", async () => {
    await expect(twinFetch("https://unmapped.example.invalid/ping")).rejects.toBeInstanceOf(TwinExternalLeakError);
  });

  it("blocks external 3xx redirects in strict createTwinFetch while allowing loopback redirects", async () => {
    const redirectServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/ext-302") {
          return new Response(null, { status: 302, headers: { location: "https://evil.example.invalid/leak" } });
        }
        if (u.pathname === "/local-302") {
          return new Response(null, { status: 302, headers: { location: "/ok" } });
        }
        if (u.pathname === "/loop") {
          return new Response(null, { status: 302, headers: { location: "/loop" } });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const origin = redirectServer.url.toString().replace(/\/$/, "");
      // Loopback 302 -> external host must throw TwinExternalLeakError
      await expect(twinFetch(`${origin}/ext-302`)).rejects.toBeInstanceOf(TwinExternalLeakError);

      // Caller-explicit redirect: "manual" returns the 302 without following
      const manual = await twinFetch(`${origin}/ext-302`, { redirect: "manual" });
      expect(manual.status).toBe(302);
      expect(manual.headers.get("location")).toBe("https://evil.example.invalid/leak");

      // Loopback 302 -> loopback target succeeds
      const localOk = await twinFetch(`${origin}/local-302`);
      expect(localOk.status).toBe(200);
      expect(await localOk.json()).toEqual({ ok: true });

      // Redirect loop terminates after max 10 hops
      await expect(twinFetch(`${origin}/loop`)).rejects.toThrow(/Too many redirects/i);

      // Strict mode without mockBaseUrl also blocks 302 -> external
      const strictNoBase = createTwinFetch({ strict: true, env: { NODE_ENV: "test" } });
      await expect(strictNoBase(`${origin}/ext-302`)).rejects.toBeInstanceOf(TwinExternalLeakError);
    } finally {
      await redirectServer.stop(true);
    }
  });

  it("returns city-specific open-data schemas for SF, LA, Chicago, and Austin via twinFetch", async () => {
    const sfRes = await twinFetch("https://data.sfgov.org/resource/pyih-qa8i.json?$limit=5");
    expect(sfRes.status).toBe(200);
    const sfRows = (await sfRes.json()) as Array<Record<string, unknown>>;
    expect(sfRows.length).toBeGreaterThan(0);
    expect(sfRows[0]!.business_id).toBeTruthy();
    expect(sfRows[0]!.business_name).toBeTruthy();

    const laRes = await twinFetch("https://data.lacity.org/resource/6rrh-rzua.json?$limit=5");
    expect(laRes.status).toBe(200);
    const laRows = (await laRes.json()) as Array<Record<string, unknown>>;
    expect(laRows.length).toBeGreaterThan(0);
    expect(laRows[0]!.location_account).toBeTruthy();
    expect(laRows[0]!.dba_name).toBeTruthy();

    const chiRes = await twinFetch("https://data.cityofchicago.org/resource/4ijn-s7e5.json?$limit=5");
    expect(chiRes.status).toBe(200);
    const chiRows = (await chiRes.json()) as Array<Record<string, unknown>>;
    expect(chiRows.length).toBeGreaterThan(0);
    expect(chiRows[0]!.inspection_id).toBeTruthy();
    expect(chiRows[0]!.dba_name).toBeTruthy();

    const atxRes = await twinFetch("https://data.austintexas.gov/resource/ecmv-9xxi.json?$limit=5");
    expect(atxRes.status).toBe(200);
    const atxRows = (await atxRes.json()) as Array<Record<string, unknown>>;
    expect(atxRows.length).toBeGreaterThan(0);
    expect(atxRows[0]!.facility_id).toBeTruthy();
    expect(atxRows[0]!.restaurant_name).toBeTruthy();
  });

  it("routes NYS SLA hrvs-fxs2 to pending principals, GitHub /users/:login to user profile, and Thumbtack v2 pros/quotes", async () => {
    const slaPendingRes = await twinFetch("https://data.ny.gov/resource/hrvs-fxs2.json?$limit=3");
    expect(slaPendingRes.status).toBe(200);
    const slaPending = (await slaPendingRes.json()) as Array<{ principal_name?: string; license_status?: string }>;
    expect(slaPending.length).toBeGreaterThan(0);
    expect(slaPending[0]!.principal_name).toBeTruthy();
    expect(slaPending[0]!.license_status).toBe("Pending");

    const slaActiveRes = await twinFetch("https://data.ny.gov/resource/9s3h-wmdd.json?$limit=3");
    expect(slaActiveRes.status).toBe(200);
    const slaActive = (await slaActiveRes.json()) as Array<{ principal_name?: string }>;
    expect(slaActive.length).toBeGreaterThan(0);
    expect(slaActive[0]!.principal_name).toBeUndefined();

    const ghUserRes = await twinFetch("https://api.github.com/users/maya_ts_nyc");
    expect(ghUserRes.status).toBe(200);
    const ghUser = (await ghUserRes.json()) as { login: string; email: string; hireable: boolean };
    expect(ghUser.login).toBe("maya_ts_nyc");
    expect(ghUser.email).toContain("@");
    expect(ghUser.hireable).toBe(true);

    const ghMissingRes = await twinFetch("https://api.github.com/users/nonexistent_user_404");
    expect(ghMissingRes.status).toBe(404);

    const ttProsRes = await twinFetch("https://pro-api.thumbtack.com/v2/pros?city=nyc");
    expect(ttProsRes.status).toBe(200);
    const ttPros = (await ttProsRes.json()) as { pros: Array<{ id: string }> };
    expect(ttPros.pros.length).toBeGreaterThan(0);

    const ttQuoteRes = await twinFetch("https://pro-api.thumbtack.com/v2/quotes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ proId: ttPros.pros[0]!.id, projectDetails: "Need photo setup" }),
    });
    expect(ttQuoteRes.status).toBe(201);
  });

  it("returns error_details.code on real Apollo 429 rate-limit responses", async () => {
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "apollo_rl_parity",
        service: "apollo",
        probability: 1,
        fault: { kind: "rate_limit_spike", multiplier: 100, retryAfterSec: 25 },
      }),
    });
    try {
      const first = await twinFetch("https://api.apollo.io/api/v1/people/match", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "ap_parity" },
        body: JSON.stringify({ first_name: "Maya", last_name: "Lin" }),
      });
      expect(first.status).toBe(200);

      const second = await twinFetch("https://api.apollo.io/api/v1/people/match", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "ap_parity" },
        body: JSON.stringify({ first_name: "Maya", last_name: "Lin" }),
      });
      expect(second.status).toBe(429);
      const body = (await second.json()) as { code?: string; error_details?: { code?: string } };
      expect(body.code).toBe("RATE_LIMIT_EXCEEDED");
      expect(body.error_details?.code).toBe("USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED");
    } finally {
      await fetch(`${mock.url}/_mock/chaos`, { method: "DELETE" });
    }
  });

  it("unifies Stripe webhook_endpoints through ctx.webhooks, preserves transfer metadata, and tags service names accurately", async () => {
    const received: Array<{ body: Record<string, unknown>; sig: string | null }> = [];
    const receiver = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        received.push({ body, sig: req.headers.get("stripe-signature") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    try {
      const hookUrl = `${receiver.url.toString().replace(/\/$/, "")}/stripe-hook`;
      const regRes = await twinFetch("https://api.stripe.com/v1/webhook_endpoints", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: hookUrl, secret: "whsec_unified_1", enabled_events: ["*"] }),
      });
      expect(regRes.status).toBe(200);

      // Transfer via ops.ts (form-encoded metadata[...]) delivers to endpoint registered via stripe.ts!
      const trRes = await twinFetch("https://api.stripe.com/v1/transfers", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          amount: "3200",
          currency: "usd",
          destination: "acct_worker_meta",
          "metadata[campaignId]": "camp_nyc_42",
          "metadata[taskId]": "task_99",
        }).toString(),
      });
      expect(trRes.status).toBe(200);
      const trJson = (await trRes.json()) as { id: string; metadata: Record<string, string> };
      expect(trJson.metadata).toEqual({ campaignId: "camp_nyc_42", taskId: "task_99" });

      // Reversal webhook carries metadata
      const revRes = await twinFetch(`https://api.stripe.com/v1/transfers/${trJson.id}/reversals`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ amount: "1000" }).toString(),
      });
      expect(revRes.status).toBe(200);

      // PaymentIntent via stripe.ts dispatches through ctx.webhooks (recorded in mock.webhooks.history)
      const piRes = await twinFetch("https://api.stripe.com/v1/payment_intents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 5000, currency: "usd", confirm: true }),
      });
      expect(piRes.status).toBe(200);

      const types = received.map((r) => r.body.type);
      expect(types).toContain("transfer.created");
      expect(types).toContain("transfer.reversed");
      expect(types).toContain("payment_intent.succeeded");
      for (const r of received) {
        expect(r.sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      }
      const reversedEvt = received.find((r) => r.body.type === "transfer.reversed")!;
      const revObj = (reversedEvt.body.data as { object: { metadata?: Record<string, string> } }).object;
      expect(revObj.metadata).toEqual({ campaignId: "camp_nyc_42", taskId: "task_99" });
      expect(mock.webhooks.history.some((h) => h.service === "stripe" && h.eventType === "payment_intent.succeeded")).toBe(true);

      // Verify real MockServiceName traffic tags (not collapsed into "ops" or "discovery")
      const trafficRes = await fetch(`${mock.url}/_mock/traffic?service=stripe`);
      const trafficJson = (await trafficRes.json()) as { entries: Array<{ path: string; service: string }> };
      expect(trafficJson.entries.some((e) => e.path === "/ops/stripe/v1/payment_intents" && e.service === "stripe")).toBe(true);
      expect(trafficJson.entries.some((e) => e.path === "/ops/stripe/v1/webhook_endpoints" && e.service === "stripe")).toBe(true);
    } finally {
      await receiver.stop(true);
    }
  });

  it("accepts creator_video proof types in RentAHuman dryRun preview, validates cloud-auth URLs with 400, and honors checkWebCaptcha probability + web service", async () => {
    const dryRunRes = await twinFetch("https://rentahuman.ai/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "create_bounty",
          arguments: {
            dryRun: true,
            pay: { type: "fixed", amount: 15000, estimatedHours: 2 },
            location: { city: "New York", country: "US", isRemoteAllowed: false },
            proof: { criteria: "Upload 30s vertical street interview", types: ["link", "video"] },
          },
        },
      }),
    });
    expect(dryRunRes.status).toBe(200);
    const dryRunJson = (await dryRunRes.json()) as { result: { structuredContent: { dryRun: { cost: { total: { amount: number } } } } } };
    expect(dryRunJson.result.structuredContent.dryRun.cost.total.amount).toBeGreaterThan(15000);

    // Malformed & non-HTTP(S) cloud-auth redirect URLs return HTTP 400 (never 500)
    const badGet = await fetch(`${mock.url}/cloud/authorize?auto=1&challenge=abc&state=st1&networkSite=not-a-valid-url`, {
      redirect: "manual",
    });
    expect(badGet.status).toBe(400);

    const jsSchemePost = await fetch(`${mock.url}/cloud/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        challenge: "abc",
        state: "st1",
        redirect_uri: "javascript:alert(1)",
      }).toString(),
    });
    expect(jsSchemePost.status).toBe(400);

    const badDenyPost = await fetch(`${mock.url}/cloud/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        decision: "deny",
        redirect_uri: "://broken",
      }).toString(),
    });
    expect(badDenyPost.status).toBe(400);

    // checkWebCaptcha: probability 0 never triggers; service "web" with probability 1 triggers 403
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "web_cap_zero",
        service: "web",
        probability: 0,
        fault: { kind: "captcha_wave", probability: 1 },
      }),
    });
    try {
      const zeroRes = await fetch(`${mock.url}/web/linkedin/jobs`);
      expect(zeroRes.status).toBe(200);

      await fetch(`${mock.url}/_mock/chaos`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "web_cap_zero",
          service: "web",
          probability: 1,
          fault: { kind: "captcha_wave", probability: 1 },
        }),
      });
      const hitRes = await fetch(`${mock.url}/web/linkedin/jobs`);
      expect(hitRes.status).toBe(403);
      expect(await hitRes.text()).toContain('data-challenge="captcha"');
    } finally {
      await fetch(`${mock.url}/_mock/chaos`, { method: "DELETE" });
    }
  });
});
