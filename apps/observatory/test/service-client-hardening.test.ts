import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { serveHttp, type HttpServer } from "../../../packages/core/src/runtime/http.ts";
import { parseServiceHealth, ServiceClient } from "../src/sources/service.ts";

describe("Observatory ServiceClient & parseServiceHealth hardening", () => {
  let http: HttpServer;
  let handler: (req: Request) => Response | Promise<Response> = () => Response.json({ ok: true });

  beforeAll(async () => {
    http = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        return handler(req);
      },
    });
  });

  afterAll(async () => {
    await http?.stop(true);
  });

  test("null/primitive JSON upstream responses do not crash ServiceClient methods", async () => {
    handler = () => new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "ntwrk" });
    expect(await client.matching("staff@example.org", true)).toMatchObject({ ok: false, code: "service_error" });
    expect(await client.reports()).toEqual({ error: "HTTP 200" });
    expect(await client.photos("staff@example.org", "m1", "audit reason")).toMatchObject({ ok: false, code: "service_error" });
    expect(await client.held("staff@example.org", "leak")).toMatchObject({ ok: false, code: "service_error" });
    expect(await client.bias("staff@example.org")).toEqual({ ok: false, error: "HTTP 200" });
    expect(await client.health()).toEqual({ error: "HTTP 200" });
  });

  test("act() does not resolve Object.prototype keys like constructor/toString from error maps", async () => {
    handler = () => Response.json({ ok: false, reason: "constructor" }, { status: 409 });
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "ntwrk" });
    const res = await client.safety("staff@example.org", { action: "lift", memberId: "m1" });
    expect(res.ok).toBe(false);
    expect(typeof res.error).toBe("string");
    expect(res.error).toBe("refused: constructor");
  });

  test("reviewPlanPreview scrubs PII in alternates and rejects probeDeadline >= start without options", async () => {
    handler = () => Response.json({
      ok: true,
      preview: {
        app: "ntwrk",
        opportunityId: "opp-1",
        revision: 1,
        deadline: 5_000_000,
        activity: "Coffee meetup",
        place: { name: "Central Cafe", area: "SoHo" },
        start: 10_000_000,
        end: 13_600_000,
        probeDeadline: 9_000_000,
        quorum: 2,
        maxSeats: 4,
        alternates: ["Call me at +1 212-555-0199 or reach alice@example.com"],
      },
    });
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "ntwrk" });
    const preview = await client.reviewPlanPreview("rev@example.org", "opp-1", 1);
    expect(preview).toBeDefined();
    expect(preview!.alternates[0]).not.toContain("212-555-0199");
    expect(preview!.alternates[0]).not.toContain("alice@example.com");

    handler = () => Response.json({
      ok: true,
      preview: {
        app: "ntwrk",
        opportunityId: "opp-1",
        revision: 1,
        deadline: 5_000_000,
        activity: "Coffee meetup",
        place: { name: "Central Cafe" },
        start: 10_000_000,
        end: 13_600_000,
        probeDeadline: 11_000_000,
        quorum: 2,
        maxSeats: 4,
        alternates: [],
      },
    });
    await expect(client.reviewPlanPreview("rev@example.org", "opp-1", 1)).rejects.toThrow("plan preview unavailable");
  });

  test("reports(), photos(), held(), and bias() tolerate null rows and do not coerce null/empty/boolean to 0", async () => {
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "love" });

    handler = () => Response.json({
      ok: true,
      reports: [
        null,
        { id: "r-null-at", kind: "unsafe", reporterId: "m1", subjectId: "m2", at: null, status: "open" },
        { id: "r-valid", kind: "unsafe", reporterId: "m1", subjectId: "m2", at: 1_700_000_000_000, status: ["held"], priorReports: null },
      ],
    });
    const reports = await client.reports();
    expect(Array.isArray(reports)).toBe(true);
    expect(reports).toEqual([
      { id: "r-valid", kind: "unsafe", reporterId: "m1", subjectId: "m2", at: 1_700_000_000_000, status: "open" },
    ]);

    handler = () => Response.json({
      ok: true,
      photos: [
        null,
        { id: "p-bad-url", url: "https://user:pass@example.com/a.jpg", expiresAt: 1_700_000_000_000 },
        { id: "p-null-exp", url: "https://cdn.example.com/a.jpg", expiresAt: null },
      ],
    });
    const photos = await client.photos("staff@example.org", "m1", "safety check");
    expect(photos).toEqual({
      ok: true,
      photos: [{ id: "p-null-exp", url: "https://cdn.example.com/a.jpg" }],
    });

    handler = () => Response.json({
      ok: true,
      items: [
        null,
        { id: "h1", createdAt: null, deadline: "", to: "alice@example.com", textHidden: "minor", text: "secret minor text" },
      ],
    });
    const held = await client.held("staff@example.org", "leak");
    expect(held.ok).toBe(true);
    if (held.ok) {
      expect(held.items).toHaveLength(1);
      expect(held.items[0]).not.toHaveProperty("createdAt");
      expect(held.items[0]).not.toHaveProperty("deadline");
      expect(held.items[0]).toMatchObject({ id: "h1", textHidden: "minor" });
      expect(held.items[0]).not.toHaveProperty("text");
      expect(held.items[0]!.to).not.toContain("alice@example.com");
    }

    handler = () => Response.json({
      ok: true,
      reports: [null, { at: NaN, report: {} }, { at: 1000, report: [] }],
    });
    const bias = await client.bias("staff@example.org");
    expect(bias).toEqual({ ok: true, reports: [] });
  });

  test("monthlyGatherings refuses cross-app client calls and invalid review ids", async () => {
    let called = false;
    handler = () => {
      called = true;
      return Response.json({ ok: true, gatherings: [] });
    };
    const loveClient = new ServiceClient({ url: http.url.href, token: "tok", app: "love" });
    expect(await loveClient.monthlyGatherings("admin@example.org", { action: "list" })).toEqual({
      status: 403,
      body: { ok: false, error: "forbidden" },
    });
    expect(called).toBe(false);

    const ntwrkClient = new ServiceClient({ url: http.url.href, token: "tok", app: "ntwrk" });
    expect(await ntwrkClient.monthlyGatherings("admin@example.org", { action: "review", id: "../evil", body: {} })).toEqual({
      status: 400,
      body: { ok: false, error: "invalid_request" },
    });
    expect(called).toBe(false);
  });

  test("parseServiceHealth rejects negative counts/timestamps and unsafe prototype keys", () => {
    const base = {
      channel: "blooio",
      matchingAllowed: true,
      lastTick: { stored: 1000, savedAt: 1000 },
      lockHolder: null,
      backlog: { outboundWaiting: 0 },
      refusals: { channel: {} },
    };
    expect(parseServiceHealth({ ...base, backlog: { outboundWaiting: -1 } })).toBeUndefined();
    expect(parseServiceHealth({ ...base, lastTick: { stored: -5, savedAt: 1000 } })).toBeUndefined();
    expect(parseServiceHealth({ ...base, refusals: { channel: { failed: -2 } } })).toBeUndefined();
    const withProto = JSON.parse('{"channel":"blooio","matchingAllowed":true,"lastTick":{"stored":1000,"savedAt":1000},"lockHolder":null,"backlog":{"outboundWaiting":0},"refusals":{"channel":{"__proto__":1}}}');
    expect(parseServiceHealth(withProto)).toBeUndefined();
  });

  test("heldPhoto sets strict CSP, referrer-policy, and content-disposition headers", async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x03, 0x01, 0x01, 0xff, 0xd9]);
    handler = () => new Response(jpeg, {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "x-network-photo-review-token": `12345.${"a".repeat(64)}`,
      },
    });
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "love" });
    const res = await client.heldPhoto("safety@example.org", `pri_${"a".repeat(32)}`, "safety review");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-disposition")).toBe("inline");
  });

  test("held() fails closed on truthy minor encodings and case-insensitive textHidden without hiding explicit adult rows", async () => {
    handler = () => Response.json({
      ok: true,
      items: [
        { id: "m-str-true", minor: "true", text: "minor string true secret" },
        { id: "m-num-1", minor: 1, text: "minor numeric 1 secret" },
        { id: "m-str-1", minor: "1", text: "minor string 1 secret" },
        { id: "m-hidden-case", textHidden: "Minor", text: "minor mixed case secret" },
        { id: "m-unknown-truthy", minor: "yes", text: "minor unrecognized truthy secret" },
        { id: "a-str-false", minor: "false", text: "adult string false text" },
        { id: "a-num-0", minor: 0, text: "adult numeric 0 text" },
        { id: "a-bool-false", minor: false, text: "adult bool false text" },
      ],
    });
    const client = new ServiceClient({ url: http.url.href, token: "tok", app: "ntwrk" });
    const held = await client.held("staff@example.org", "leak");
    expect(held.ok).toBe(true);
    if (held.ok) {
      const byId = new Map(held.items.map(i => [i.id, i]));
      for (const id of ["m-str-true", "m-num-1", "m-str-1", "m-hidden-case", "m-unknown-truthy"]) {
        expect(byId.get(id)).toMatchObject({ id, textHidden: "minor" });
        expect(byId.get(id)).not.toHaveProperty("text");
      }
      expect(byId.get("a-str-false")).toMatchObject({ id: "a-str-false", text: "adult string false text" });
      expect(byId.get("a-str-false")).not.toHaveProperty("textHidden");
      expect(byId.get("a-num-0")).toMatchObject({ id: "a-num-0", text: "adult numeric 0 text" });
      expect(byId.get("a-num-0")).not.toHaveProperty("textHidden");
      expect(byId.get("a-bool-false")).toMatchObject({ id: "a-bool-false", text: "adult bool false text" });
      expect(byId.get("a-bool-false")).not.toHaveProperty("textHidden");
    }
  });
});
