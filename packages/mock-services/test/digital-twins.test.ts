import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { usageOf } from "../../core/src/llm.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {
  createMockGmailClient,
  signDubPayload,
  signGenericHmacPayload,
  signRentAHumanPayload,
  signStripePayload,
  signTremendousPayload,
  signTwilioSignature,
  startMockServices,
  type MockServicesServer,
} from "../src/index.ts";

describe("Digital Twin wire contracts", () => {
  const servers: Array<MockServicesServer | HttpServer> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function spawnMock(seed = 101): Promise<MockServicesServer> {
    const mock = await startMockServices({ seed });
    servers.push(mock);
    return mock;
  }

  async function spawnReceiver(): Promise<{
    url: string;
    received: Array<{ path: string; headers: Record<string, string>; rawBody: string }>;
  }> {
    const received: Array<{ path: string; headers: Record<string, string>; rawBody: string }> = [];
    const srv = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        const rawBody = await req.text();
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        received.push({ path: u.pathname, headers, rawBody });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    servers.push(srv);
    return { url: srv.url.toString().replace(/\/$/, ""), received };
  }

  it("Tremendous binds order retries to external_id and the original reward", async () => {
    const mock = await spawnMock();
    const api = mock.url + "/ops/tremendous/api/v2";
    const balance = async () => {
      const body = await (await fetch(api + "/funding_sources")).json() as {
        funding_sources: [{ meta: { available_cents: number } }];
      };
      return body.funding_sources[0].meta.available_cents;
    };
    const post = (body: unknown, key?: string) => fetch(api + "/orders", {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify(body),
    });
    const external_id = "reward-21";
    const value = { denomination: 30, currency_code: "USD" };
    const recipient = { email: "worker@example.test", name: "Worker" };
    const reward = { value, recipient, delivery: { method: "EMAIL" }, campaign_id: "test" };
    const order = { external_id, reward };
    const initial = await balance();
    const created = await post(order, "first");
    assert.equal(created.status, 200);
    const retries = await Promise.all([
      post(order, "first"),
      post({ reward: { ...reward, value: { currency_code: "USD", denomination: 30 } }, external_id }),
      post({ external_id, reward: { ...reward, value: { ...value, denomination: 50 } } }),
      post({ external_id, reward: { ...reward, recipient: { ...recipient, email: "other@example.test" } } }, "next"),
    ]);
    assert.deepEqual(retries.map(r => r.status), [201, 201, 409, 409]);
    const original = await created.json() as { order: { id: string } };
    for (const r of retries.slice(0, 2)) assert.deepEqual(await r.json(), original);
    const lookup = await fetch(api + "/orders?external_id=" + external_id);
    assert.deepEqual(await lookup.json(), { orders: [original.order] });
    assert.equal(await balance(), initial - 3000);
    const unkeyed = await post({ reward });
    assert.equal(unkeyed.status, 200);
    const { order: unkeyedOrder } = await unkeyed.json() as { order: { id: string; external_id?: string } };
    assert.ok(unkeyedOrder.id);
    assert.equal(unkeyedOrder.external_id, undefined);
    const byGeneratedId = await fetch(api + "/orders?external_id=" + unkeyedOrder.id);
    assert.deepEqual(await byGeneratedId.json(), { orders: [] });
  });

  it("Tremendous replays Idempotency-Key retries whose JSON keys are reordered", async () => {
    const mock = await spawnMock();
    const api = mock.url + "/ops/tremendous/api/v2";
    const balance = async () => {
      const body = await (await fetch(api + "/funding_sources")).json() as {
        funding_sources: [{ meta: { available_cents: number } }];
      };
      return body.funding_sources[0].meta.available_cents;
    };
    const post = (rawBody: string) => fetch(api + "/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "gift-retry-1" },
      body: rawBody,
    });
    const initial = await balance();
    const created = await post(
      '{"reward":{"value":{"denomination":30,"currency_code":"USD"},"recipient":{"email":"worker@example.test"}}}',
    );
    assert.equal(created.status, 200);
    const original = await created.json() as { order: { id: string } };
    // Same parameters, different key order and whitespace: a retry, not a conflict.
    const retry = await post(
      '{ "reward": { "recipient": { "email": "worker@example.test" }, "value": { "currency_code": "USD", "denomination": 30 } } }',
    );
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), original);
    assert.equal(await balance(), initial - 3000);
    // A genuinely different amount under the same key still conflicts.
    const conflict = await post(
      '{"reward":{"value":{"denomination":50,"currency_code":"USD"},"recipient":{"email":"worker@example.test"}}}',
    );
    assert.equal(conflict.status, 409);
    assert.equal(await balance(), initial - 3000);
  });

  it("serves Gmail Web DOM twin with multi-account slots, sent persistence, row injection, and takeover faults", async () => {
    const mock = await spawnMock(11);
    const gm = createMockGmailClient(mock);

    await gm.configure({ collapseRecipients: true });

    const slot1Html = await (await fetch(gm.slotUrl(1, "#inbox"))).text();
    assert.ok(slot1Html.includes("operator@example.test"));
    assert.ok(slot1Html.includes("Google membership"));
    assert.ok(slot1Html.includes('id="compose-btn"'));
    assert.ok(slot1Html.includes('id="stale-minimized"'));
    assert.ok(slot1Html.includes('id="preexisting-open"'));
    assert.ok(slot1Html.includes("system-ui"));
    assert.ok(slot1Html.includes("COLLAPSE_RECIPIENTS = true"));
    assert.ok(slot1Html.includes("newer_than:"));
    assert.ok(slot1Html.includes('attachmentsBox.className = "attachments"'));
    assert.ok(slot1Html.includes('chip.className = "attachment-chip"'));

    await gm.configure({ showPreexistingDraft: false });
    const cleanHtml = await (await fetch(gm.slotUrl(1, "#inbox"))).text();
    assert.equal(cleanHtml.includes('id="preexisting-open"'), false);
    assert.ok(cleanHtml.includes('id="compose-btn"'));
    await gm.configure({ showPreexistingDraft: true });

    await gm.inject({ kind: "reply", fromEmail: "owner@bleecker.example", subject: "Re: Coffee", snippet: "Count us in" });
    await gm.inject({ kind: "bounce", bouncedRecipient: "dead@venue.example" });
    await gm.inject({ kind: "stop", fromEmail: "nope@venue.example" });
    await gm.inject({ kind: "minor", fromEmail: "teen@school.example" });
    await gm.inject({ kind: "newsletter" });

    const rowsRes = await fetch(`${mock.url}/gmail/api/rows`);
    const rowsJson = (await rowsRes.json()) as { rows: Array<{ bucket: string; kind?: string; bouncedRecipient?: string }> };
    assert.equal(rowsJson.rows.length, 5);
    assert.equal(rowsJson.rows.filter((r) => r.bucket === "bounce").length, 1);
    assert.equal(rowsJson.rows.find((r) => r.kind === "bounce")?.bouncedRecipient, "dead@venue.example");

    const sentRes = await fetch(`${mock.url}/gmail/api/mock-sent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slot: "1",
        account: "operator@example.test",
        to: ["owner@bleecker.example"],
        subject: "QR Kit",
        bodyText: "Shipping your kit today.",
        bodyHtml: "<p>Shipping your kit today.</p>",
        attachments: ["qr-pack.pdf"],
      }),
    });
    assert.equal(sentRes.status, 200);
    const sentJson = (await sentRes.json()) as { ok: boolean; threadId: string };
    assert.equal(sentJson.ok, true);
    assert.ok(sentJson.threadId.length > 0);

    const stateJson = await gm.state();
    assert.equal((stateJson.sent as unknown[]).length, 1);

    await gm.setFault("captcha");
    const captchaHtml = await (await fetch(gm.slotUrl(1))).text();
    assert.ok(captchaHtml.includes('data-ntwrk-takeover="needs_takeover"'));
    assert.ok(captchaHtml.includes("captcha_or_2fa_challenge_detected"));

    await gm.setFault("session_expired");
    const loginHtml = await (await fetch(gm.slotUrl(1))).text();
    assert.ok(loginHtml.includes('action="/ServiceLogin"'));
    assert.ok(loginHtml.includes('name="Passwd"'));

    await gm.setFault("account_mismatch");
    const mismatchHtml = await (await fetch(gm.slotUrl(1))).text();
    assert.ok(mismatchHtml.includes("wrong-slot@example.test"));

    await gm.setFault("none");
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "gmail_captcha_chaos",
        service: "gmail_web",
        probability: 1,
        fault: { kind: "captcha_wave", probability: 1 },
      }),
    });
    const chaosCaptcha = await (await fetch(gm.slotUrl(0))).text();
    assert.ok(chaosCaptcha.includes("captcha_or_2fa_challenge_detected"));
  });

  it("enforces Apollo.io auth, pagination, work-email matching, credit accounting, and 429 chaos", async () => {
    const mock = await spawnMock(22);

    const noKey = await fetch(`${mock.url}/ops/apollo/v1/mixed_people/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q_keywords: "coffee" }),
    });
    assert.equal(noKey.status, 401);

    const badKey = await fetch(`${mock.url}/ops/apollo/api/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "invalid" },
      body: JSON.stringify({ first_name: "Maya", last_name: "Lin" }),
    });
    assert.equal(badKey.status, 401);

    const page1 = await fetch(`${mock.url}/ops/apollo/v1/mixed_people/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_test_key" },
      body: JSON.stringify({ person_locations: ["New York"], page: 1, per_page: 2 }),
    });
    assert.equal(page1.status, 200);
    const p1Json = (await page1.json()) as {
      people: Array<{ id: string; email: string }>;
      pagination: { page: number; per_page: number; total_entries: number; total_pages: number };
    };
    assert.equal(p1Json.people.length, 2);
    assert.equal(p1Json.pagination.page, 1);
    assert.ok(p1Json.pagination.total_entries >= 4);
    assert.ok(p1Json.pagination.total_pages >= 2);

    const matchRes = await fetch(`${mock.url}/ops/apollo/api/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_test_key" },
      body: JSON.stringify({
        first_name: "Maya",
        last_name: "Lin",
        domain: "bleeckerroasters.example",
        reveal_personal_emails: false,
        reveal_phone_number: false,
      }),
    });
    assert.equal(matchRes.status, 200);
    assert.equal(matchRes.headers.get("x-apollo-credits-used"), "1");
    const matchJson = (await matchRes.json()) as { person: Record<string, unknown> };
    assert.equal(matchJson.person.email, "maya@bleeckerroasters.example");
    assert.equal(matchJson.person.email_status, "verified");
    assert.equal("personal_emails" in matchJson.person, false);
    assert.equal("phone_numbers" in matchJson.person, false);

    const orgSearch = await fetch(`${mock.url}/ops/apollo/v1/organizations/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_test_key" },
      body: JSON.stringify({ q_organization_name: "Roasters" }),
    });
    assert.equal(orgSearch.status, 200);
    const orgJson = (await orgSearch.json()) as { organizations: Array<{ primary_domain: string }> };
    assert.ok(orgJson.organizations.length >= 2);

    const orgEnrich = await fetch(`${mock.url}/ops/apollo/v1/organizations/enrich?domain=bleeckerroasters.example`, {
      headers: { "x-api-key": "ap_test_key" },
    });
    assert.equal(orgEnrich.status, 200);
    const enrichJson = (await orgEnrich.json()) as { organization: { name: string } };
    assert.equal(enrichJson.organization.name, "Bleecker Roasters");

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "apollo_rl",
        service: "apollo",
        probability: 1,
        fault: { kind: "rate_limit_spike", multiplier: 100, retryAfterSec: 30 },
      }),
    });
    await fetch(`${mock.url}/ops/apollo/v1/organizations/enrich?domain=bleeckerroasters.example`, {
      headers: { "x-api-key": "ap_test_key" },
    });
    const rlRes = await fetch(`${mock.url}/ops/apollo/v1/organizations/enrich?domain=bleeckerroasters.example`, {
      headers: { "x-api-key": "ap_test_key" },
    });
    assert.equal(rlRes.status, 429);
    assert.equal(rlRes.headers.get("retry-after"), "30");
  });

  it("supports Surplus Intelligence & OpenAI LLM twin with auth, usage/cost telemetry, scripting, and failover", async () => {
    const mock = await spawnMock(33);

    const noAuth = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(noAuth.status, 401);

    const modelsRes = await fetch(`${mock.url}/llm/surplus/v1/models`, {
      headers: { authorization: "Bearer surplus-test" },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    assert.ok(modelsJson.data.some((m) => m.id === "gpt-6-luna"));

    await fetch(`${mock.url}/_mock/llm/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "surplus",
        match: "failover-test",
        status: 503,
        retryAfterSec: 2,
        once: true,
      }),
    });
    await fetch(`${mock.url}/_mock/llm/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        match: "failover-test",
        content: '{"verdict":"approve","explanation":"fallback succeeded"}',
        promptTokens: 120,
        completionTokens: 40,
        reasoningTokens: 16,
        cachedTokens: 60,
      }),
    });

    const firstAttempt = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer surplus-test" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "run failover-test" }],
      }),
    });
    assert.equal(firstAttempt.status, 503);
    assert.equal(firstAttempt.headers.get("retry-after"), "2");

    const fallbackAttempt = await fetch(`${mock.url}/llm/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer openai-test" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "run failover-test" }],
      }),
    });
    assert.equal(fallbackAttempt.status, 200);
    const fbData = (await fallbackAttempt.json()) as Record<string, unknown>;
    const parsedUsage = usageOf(fbData, "gpt-6-luna");
    assert.equal(parsedUsage.usage.promptTokens, 120);
    assert.equal(parsedUsage.usage.completionTokens, 40);
    assert.equal(parsedUsage.usage.reasoningTokens, 16);
    assert.equal(parsedUsage.usage.cachedPromptTokens, 60);
    assert.equal(parsedUsage.costKnown, true);

    const surplusBody = JSON.stringify({
      model: "gpt-6-luna",
      prompt_cache_key: "mkt-cache-1",
      reasoning_effort: "medium",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "Evaluate outreach copy and return json" }],
    });
    const surplusMiss = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer surplus-test" },
      body: surplusBody,
    });
    assert.equal(surplusMiss.status, 200);
    const surplusMissData = (await surplusMiss.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { buyer_cost_micro: number; prompt_tokens_details: { cached_tokens: number } };
    };
    assert.ok(surplusMissData.usage.buyer_cost_micro > 0);
    assert.equal(surplusMissData.usage.prompt_tokens_details.cached_tokens, 0);

    const surplusOk = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer surplus-test" },
      body: surplusBody,
    });
    assert.equal(surplusOk.status, 200);
    const surplusData = (await surplusOk.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { buyer_cost_micro: number; prompt_tokens_details: { cached_tokens: number } };
    };
    assert.ok(surplusData.usage.buyer_cost_micro > 0);
    assert.ok(surplusData.usage.prompt_tokens_details.cached_tokens > 0);
    const parsedContent = JSON.parse(surplusData.choices[0]!.message.content) as { ok: boolean };
    assert.equal(parsedContent.ok, true);
  });

  it("caps LLM twin completion usage at max_completion_tokens", async () => {
    const mock = await spawnMock(34);
    const chat = async (extra: Record<string, unknown>) => {
      const res = await fetch(mock.url + "/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer openai-test" },
        body: JSON.stringify({
          model: "gpt-6-luna",
          messages: [{ role: "user", content: "hi" }],
          ...extra,
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as {
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      };
    };
    const capped = await chat({ max_completion_tokens: 1 });
    assert.equal(capped.usage.completion_tokens, 1);
    assert.equal(capped.usage.total_tokens, capped.usage.prompt_tokens + 1);
    const uncapped = await chat({});
    assert.ok(uncapped.usage.completion_tokens > 1);
    assert.equal(
      uncapped.usage.total_tokens,
      uncapped.usage.prompt_tokens + uncapped.usage.completion_tokens,
    );
  });

  it("serves all Discovery routes including Meetup GraphQL, 7-city Socrata, YouTube Atom, Partiful JSON-LD, and rate-limits", async () => {
    const mock = await spawnMock(44);

    const meetup = await fetch(`${mock.url}/discovery/meetup?city=nyc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "query { keywordSearch { edges { node { result { id } } } } }" }),
    });
    assert.equal(meetup.status, 200);
    const meetupJson = (await meetup.json()) as { data: { keywordSearch: { edges: unknown[] } } };
    assert.equal(meetupJson.data.keywordSearch.edges.length, 3);

    const slaPending = await (await fetch(`${mock.url}/discovery/nys_sla_pending`)).json() as Array<{ license_status: string }>;
    assert.equal(slaPending[0]!.license_status, "Pending");

    for (const host of ["data.sfgov.org", "data.lacity.org", "data.cityofchicago.org", "data.austintexas.gov", "data.miami.gov", "data.london.gov.uk"]) {
      const res = await fetch(`${mock.url}/discovery/city_open_data?host=${host}`);
      assert.equal(res.status, 200);
      const rows = (await res.json()) as unknown[];
      assert.ok(rows.length >= 1, `expected rows for ${host}`);
    }

    const ytRes = await fetch(`${mock.url}/discovery/youtube?channel_id=UCtest99`);
    assert.equal(ytRes.status, 200);
    assert.ok((await ytRes.text()).includes("<yt:channelId>UCtest99</yt:channelId>"));

    const partifulRes = await fetch(`${mock.url}/discovery/partiful/nyc-supper-1`);
    assert.equal(partifulRes.status, 200);
    assert.ok((await partifulRes.text()).includes('type="application/ld+json"'));

    const ghSearch = (await (await fetch(`${mock.url}/discovery/github/search/users?q=nyc`)).json()) as {
      items: Array<{ login: string }>;
    };
    const seededLogin = ghSearch.items[0]!.login;
    const ghUser = await fetch(`${mock.url}/discovery/github/users/${seededLogin}`);
    assert.equal(ghUser.status, 200);
    assert.ok(ghUser.headers.get("x-ratelimit-limit"));
    const ghUserJson = (await ghUser.json()) as { login: string; email: string | null };
    assert.equal(ghUserJson.login, seededLogin);
    const ghMissing = await fetch(`${mock.url}/discovery/github/users/nonexistent-octodev-999999`);
    assert.equal(ghMissing.status, 404);

    const secJson = (await (await fetch(`${mock.url}/discovery/sec`)).json()) as {
      hits: { hits: Array<{ _source: { ciks: string[]; biz_locations: string[] } }> };
    };
    assert.ok(secJson.hits.hits[0]!._source.ciks.length > 0);
    assert.ok(secJson.hits.hits[0]!._source.biz_locations.length > 0);

    const oaJson = (await (await fetch(`${mock.url}/discovery/openalex`)).json()) as {
      results: Array<{ last_known_institutions: Array<{ display_name: string }> }>;
    };
    assert.ok(oaJson.results[0]!.last_known_institutions.length > 0);

    const ebNested = (await (await fetch(`${mock.url}/discovery/eventbrite/san-francisco/events`)).json()) as { city: string };
    assert.equal(ebNested.city, "sf");

    await fetch(`${mock.url}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "disc_rl",
        service: "discovery",
        probability: 1,
        fault: { kind: "rate_limit_spike", multiplier: 200, retryAfterSec: 15 },
      }),
    });
    await fetch(`${mock.url}/discovery/hn`);
    const rl = await fetch(`${mock.url}/discovery/hn`);
    assert.equal(rl.status, 429);
    assert.equal(rl.headers.get("retry-after"), "15");
  });

  it("verifies Social, Ads, Dub, Stripe, RentAHuman, Twilio DTMF, and Email twins with signed webhooks and idempotency conflicts", async () => {
    const mock = await spawnMock(55);
    const receiver = await spawnReceiver();

    const igMedia = await (await fetch(`${mock.url}/social/instagram/v21.0/178414/media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caption: "NYC launch" }),
    })).json() as { id: string };
    const igStatus = await (await fetch(`${mock.url}/social/instagram/v21.0/${igMedia.id}`)).json() as { status_code: string };
    assert.equal(igStatus.status_code, "FINISHED");
    const igPub = await fetch(`${mock.url}/social/instagram/v21.0/178414/media_publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ creation_id: igMedia.id }),
    });
    assert.equal(igPub.status, 200);
    const igBad = await fetch(`${mock.url}/social/instagram/v21.0/178414/media_publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ creation_id: "missing_999" }),
    });
    assert.equal(igBad.status, 400);

    const dcBadAuth = await fetch(`${mock.url}/social/discord/api/v10/users/@me/channels`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Invalid token" },
      body: JSON.stringify({ recipient_id: "u_99" }),
    });
    assert.equal(dcBadAuth.status, 401);

    const dcDmChan = await (await fetch(`${mock.url}/social/discord/api/v10/users/@me/channels`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bot mock_bot_token" },
      body: JSON.stringify({ recipient_id: "u_99" }),
    })).json() as { id: string };
    await fetch(`${mock.url}/social/discord/api/v10/channels/${dcDmChan.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bot mock_bot_token" },
      body: JSON.stringify({ content: "Hey from NYC" }),
    });

    await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipients: ["urn:li:person:1", "urn:li:person:2"], body: "Partnership note" }),
    });

    const ttInit = await (await fetch(`${mock.url}/social/tiktok/v2/post/publish/video/init`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ post_info: { title: "West Village video" } }),
    })).json() as { data: { publish_id: string; upload_url: string } };
    const ttUp = await fetch(ttInit.data.upload_url, {
      method: "PUT",
      headers: { "content-type": "video/mp4" },
      body: new Uint8Array([0, 1, 2, 3, 4]),
    });
    assert.equal(ttUp.status, 200);

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "x", url: `${receiver.url}/hooks/x`, secret: "x_sec" }),
    });
    await fetch(`${mock.url}/_mock/social/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platform: "x", fromHandle: "alice", text: "STOP texting me" }),
    });
    const xHook = receiver.received.find((r) => r.path === "/hooks/x");
    assert.ok(xHook);
    assert.equal(xHook.headers["x-webhook-signature"], signGenericHmacPayload("x_sec", xHook.rawBody));
    const xHookJson = JSON.parse(xHook.rawBody) as { handle: string; from_handle: string; opt_out: boolean };
    assert.equal(xHookJson.handle, "alice");
    assert.equal(xHookJson.from_handle, "alice");
    assert.equal(xHookJson.opt_out, true);

    const gadsCreate = await fetch(`${mock.url}/ads/google/v18/customers/900/campaigns:mutate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operations: [{ create: { name: "Search NYC", budgetMicros: 75_000_000 } }] }),
    });
    assert.equal(gadsCreate.status, 200);
    await fetch(`${mock.url}/ads/google/v18/customers/900:uploadClickConversions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "signup", event_id: "ev_1", value: 12 }),
    });
    const gadsSearch = await (await fetch(`${mock.url}/ads/google/v18/customers/900/googleAds:search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "SELECT campaign.id FROM campaign" }),
    })).json() as { results: Array<{ campaignBudget: { amountMicros: string }; metrics: { conversions: number } }> };
    assert.equal(gadsSearch.results[0]!.campaignBudget.amountMicros, "75000000");
    assert.equal(gadsSearch.results[0]!.metrics.conversions, 1);

    const rdCamp = await fetch(`${mock.url}/ads/reddit/api/v3/ad_accounts/rd_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { name: "r/nyc launch", daily_budget_cents: 4500 } }),
    });
    assert.equal(rdCamp.status, 201);
    const xCamp = await fetch(`${mock.url}/ads/x/12/accounts/x_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "X NYC", daily_budget_cents: 5000 }),
    });
    assert.equal(xCamp.status, 201);

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "dub", url: `${receiver.url}/hooks/dub`, secret: "dub_sec" }),
    });
    const dubLink = await (await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://ntwrk.party/?city=nyc", key: "qr-nyc-9", tagNames: ["nyc", "venue"] }),
    })).json() as { id: string; tags: Array<{ id: string; name: string; color: string }>; tagNames: string[] };
    assert.deepEqual(dubLink.tags.map((t) => t.name), ["nyc", "venue"]);
    assert.deepEqual(dubLink.tagNames, ["nyc", "venue"]);
    const dubGet = await fetch(`${mock.url}/ops/dub/links/${dubLink.id}`);
    assert.equal(dubGet.status, 200);
    const redir = await fetch(`${mock.url}/go/qr-nyc-9`, { redirect: "manual" });
    assert.equal(redir.status, 302);
    const dubHook = receiver.received.find((r) => r.path === "/hooks/dub");
    assert.ok(dubHook);
    assert.equal(dubHook.headers["dub-signature"], signDubPayload("dub_sec", dubHook.rawBody));

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "stripe", url: `${receiver.url}/hooks/stripe`, secret: "whsec_stripe_1" }),
    });
    const tr1 = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "idempotency-key": "tr-key-1" },
      body: new URLSearchParams({ amount: "4500", currency: "usd", destination: "acct_worker_1" }).toString(),
    });
    assert.equal(tr1.status, 200);
    const tr1Json = (await tr1.json()) as { id: string; amount: number };
    const trReplay = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "idempotency-key": "tr-key-1" },
      body: new URLSearchParams({ amount: "4500", currency: "usd", destination: "acct_worker_1" }).toString(),
    });
    assert.equal(trReplay.status, 200);
    assert.equal(trReplay.headers.get("idempotent-replayed"), "true");
    const trConflict = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "idempotency-key": "tr-key-1" },
      body: new URLSearchParams({ amount: "9900", currency: "usd", destination: "acct_worker_1" }).toString(),
    });
    assert.equal(trConflict.status, 400);
    const trConflictJson = (await trConflict.json()) as { error: { type: string } };
    assert.equal(trConflictJson.error.type, "idempotency_error");

    const stripeHook = receiver.received.find((r) => r.path === "/hooks/stripe");
    assert.ok(stripeHook);
    const tsMatch = /t=(\d+),/.exec(stripeHook.headers["stripe-signature"] ?? "");
    assert.ok(tsMatch);
    assert.equal(
      stripeHook.headers["stripe-signature"],
      signStripePayload("whsec_stripe_1", Number(tsMatch[1]), stripeHook.rawBody),
    );

    const revRes = await fetch(`${mock.url}/ops/stripe/v1/transfers/${tr1Json.id}/reversals`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ amount: "1500" }).toString(),
    });
    assert.equal(revRes.status, 200);
    const balJson = (await (await fetch(`${mock.url}/ops/stripe/v1/balance`)).json()) as {
      available: Array<{ amount: number }>;
    };
    assert.equal(balJson.available[0]!.amount, 2_500_000 - 4500 + 1500);

    const stripeState = (await (await fetch(`${mock.url}/_mock/state/stripe`)).json()) as {
      balanceCents: number;
      transfers: Array<{ id: string }>;
      financialAccounts: Array<{ id: string }>;
      accounts: Array<{ id: string }>;
    };
    assert.equal(stripeState.balanceCents, 2_500_000 - 4500 + 1500);
    assert.equal(stripeState.transfers.length, 1);
    assert.ok(stripeState.financialAccounts.length >= 1);
    assert.ok(stripeState.accounts.length >= 1);

    const rahReg = await fetch(`${mock.url}/ops/rentahuman/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `${receiver.url}/hooks/rah`, secret: "rah_sec_1" }),
    });
    assert.equal(rahReg.status, 201);

    const rahCreate = await (await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "rah-1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_bounty", arguments: { title: "Place 50 fliers", total_escrow_usd: 125.5 } } }),
    })).json() as {
      result: {
        bounty_id: string;
        structuredContent: { bountyId: string; status: string; charge: { amount: number; currency: string } };
      };
    };
    assert.equal(rahCreate.result.structuredContent.bountyId, rahCreate.result.bounty_id);
    assert.equal(rahCreate.result.structuredContent.status, "open");
    assert.deepEqual(rahCreate.result.structuredContent.charge, { amount: 12550, currency: "usd" });
    const rahConflict = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "rah-1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_bounty", arguments: { title: "Different title" } } }),
    });
    assert.equal(rahConflict.status, 409);

    const rahApprove = await (await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "approve_proof", arguments: { bounty_id: rahCreate.result.bounty_id } } }),
    })).json() as { result: { status: string } };
    assert.equal(rahApprove.result.status, "approved");

    const rahHooks = receiver.received.filter((r) => r.path === "/hooks/rah");
    assert.equal(rahHooks.length, 2);
    for (const h of rahHooks) {
      assert.equal(h.headers["x-rentahuman-signature"], signRentAHumanPayload("rah_sec_1", h.rawBody));
    }
    const rahState = (await (await fetch(`${mock.url}/_mock/state/rentahuman`)).json()) as {
      bounties: Array<{ bountyId: string; status: string }>;
      mcp: { bounties: Array<{ bountyId: string; status: string }>; dispatchedWebhooks: unknown[] };
    };
    assert.equal(rahState.bounties.length, 1);
    assert.equal(rahState.mcp.bounties.length, 1);
    assert.equal(rahState.mcp.bounties[0]!.status, "approved");
    assert.equal(rahState.mcp.dispatchedWebhooks.length, 2);

    await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "tremendous", url: `${receiver.url}/hooks/tremendous`, secret: "trm_sec_1" }),
    });
    const trmOrder = await fetch(`${mock.url}/ops/tremendous/api/v2/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ external_id: "payout-ext-1" }),
    });
    assert.equal(trmOrder.status, 200);
    const trmHook = receiver.received.find((r) => r.path === "/hooks/tremendous");
    assert.ok(trmHook);
    assert.equal(
      trmHook.headers["tremendous-webhook-signature"],
      signTremendousPayload("trm_sec_1", trmHook.rawBody),
    );
    const trmPayload = JSON.parse(trmHook.rawBody) as { event: string; payload: { resource: { id: string } } };
    assert.equal(trmPayload.event, "REWARDS.DELIVERY.SUCCEEDED");
    assert.ok(trmPayload.payload.resource.id.startsWith("trm_"));

    const rahFault = await (await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_bounty", arguments: { title: "bad", force_error: true } } }),
    })).json() as { error: { code: number } };
    assert.equal(rahFault.error.code, -32001);

    const gatherUrl = `${receiver.url}/hooks/twilio-dtmf`;
    const callRes = await (await fetch(`${mock.url}/twilio/2010-04-01/Accounts/AC123/Calls.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        To: "+12125550177",
        From: "+14155550100",
        Twiml: `<Response><Gather action="${gatherUrl}" numDigits="1"><Say>Press 1</Say></Gather></Response>`,
      }).toString(),
    })).json() as { sid: string; gather_action: string };
    assert.equal(callRes.gather_action, gatherUrl);

    await fetch(`${mock.url}/_mock/twilio/dtmf`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callSid: callRes.sid, digits: "1", authToken: "tw_auth_secret" }),
    });
    const dtmfHook = receiver.received.find((r) => r.path === "/hooks/twilio-dtmf");
    assert.ok(dtmfHook);
    const dtmfParams = Object.fromEntries(new URLSearchParams(dtmfHook.rawBody).entries());
    assert.equal(dtmfParams.Digits, "1");
    assert.equal(
      dtmfHook.headers["x-twilio-signature"],
      signTwilioSignature("tw_auth_secret", gatherUrl, dtmfParams),
    );

    const resendSend = await (await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "ops@ntwrk.party", to: ["venue@example.test"], subject: "Hello", text: "World" }),
    })).json() as { id: string };
    const resendGet = await (await fetch(`${mock.url}/email/resend/emails/${resendSend.id}`)).json() as { id: string; last_event: string };
    assert.equal(resendGet.id, resendSend.id);
    assert.ok(resendGet.last_event.length > 0);
  });

  it("supports WebDriverAgent (WDA) Digital Twin lifecycle, valid PNG screenshots, state inspection, and reset", async () => {
    const mock = await spawnMock(66);

    const statusBefore = await (await fetch(`${mock.url}/wda/status`)).json() as {
      sessionId: string | null;
      value: { ready: boolean; os: { name: string; version: string } };
    };
    assert.equal(statusBefore.sessionId, null);
    assert.equal(statusBefore.value.ready, true);
    assert.equal(statusBefore.value.os.name, "iOS");

    const created = await (await fetch(`${mock.url}/wda/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capabilities: { bundleId: "com.apple.Preferences" } }),
    })).json() as { sessionId: string; value: { sessionId: string } };
    assert.ok(created.sessionId.startsWith("wda_sess_"));
    assert.equal(created.value.sessionId, created.sessionId);

    const statusActive = await (await fetch(`${mock.url}/wda/status`)).json() as { sessionId: string | null };
    assert.equal(statusActive.sessionId, created.sessionId);

    const telRes = await fetch(`${mock.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial: "IOS-TWIN-0001", batteryPct: 64, tempC: 33.5 }),
    });
    assert.equal(telRes.status, 200);

    const battery = await (await fetch(`${mock.url}/wda/session/${created.sessionId}/wda/batteryInfo`)).json() as {
      value: { level: number; state: number };
    };
    assert.equal(battery.value.level, 0.64);

    const devicesState = await (await fetch(`${mock.url}/_mock/state/devices`)).json() as {
      activeWdaSessions: number;
      wdaBatteryLevel: number;
    };
    assert.equal(devicesState.activeWdaSessions, 1);
    assert.equal(devicesState.wdaBatteryLevel, 0.64);

    const tapRes = await fetch(`${mock.url}/wda/session/${created.sessionId}/wda/tap/0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 180, y: 420 }),
    });
    assert.equal(tapRes.status, 200);

    const keysRes = await fetch(`${mock.url}/wda/session/${created.sessionId}/wda/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: ["H", "i"] }),
    });
    assert.equal(keysRes.status, 200);

    const launchRes = await fetch(`${mock.url}/wda/session/${created.sessionId}/wda/apps/launch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bundleId: "com.burbn.instagram" }),
    });
    assert.equal(launchRes.status, 200);

    const shot = await (await fetch(`${mock.url}/wda/session/${created.sessionId}/screenshot`)).json() as {
      sessionId: string;
      value: string;
    };
    const pngBytes = Buffer.from(shot.value, "base64");
    assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const wdaState = await (await fetch(`${mock.url}/_mock/state/wda`)).json() as {
      sessions: Array<{ sessionId: string; activeBundleId?: string }>;
      actions: Array<{ kind: string }>;
      closedSessions: number;
    };
    assert.equal(wdaState.sessions.length, 1);
    assert.equal(wdaState.sessions[0]!.activeBundleId, "com.burbn.instagram");
    assert.deepEqual(
      wdaState.actions.map((a) => a.kind),
      ["create_session", "battery_info", "tap", "keys", "apps_launch", "screenshot"],
    );

    const delRes = await fetch(`${mock.url}/wda/session/${created.sessionId}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    const afterDel = await fetch(`${mock.url}/wda/session/${created.sessionId}/wda/tap/0`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 1, y: 1 }),
    });
    assert.equal(afterDel.status, 404);

    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 66 }),
    });
    const resetState = await (await fetch(`${mock.url}/_mock/state/wda`)).json() as {
      sessions: unknown[];
      actions: unknown[];
      closedSessions: number;
    };
    assert.equal(resetState.sessions.length, 0);
    assert.equal(resetState.actions.length, 0);
    assert.equal(resetState.closedSessions, 0);
  });
});
