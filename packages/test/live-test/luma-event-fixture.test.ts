import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";

const calendar = { id: "cal-fixture001", is_personal: false };
const fixture = "sanity-12345678";
const slug = `ntwrk-854-${fixture}`;
const eventId = "evt-fixture001";
const keyId = "apik-fixture001";
const requestPath = "/v1/events/cancel/request";
const confirmPath = "/v1/events/cancel";
const getPath = "/v1/events/get";
const env = { LUMA_API_KEY: "synthetic-luma-key", LIVE_TEST_LUMA_CALENDAR_ID: calendar.id };

async function runFixture(variant: string, fault: "calendar" | "create" | "approval" | "guest" | "new-guest" | "wrong-event" | "paid" | "cancel" | "deleted" | "redirect" | "none" = "none", flags = ["--calendar-fixture"]) {
  const requests: Array<{ path: string; method: string; body: Record<string, unknown>; target: string }> = [];
  let create: Record<string, unknown> = {};
  let cancelled = false;
  let cancellationRequested = false;
  const empty = { guests: 0, tickets: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString();
    const body = rawBody ? JSON.parse(rawBody) : {};
    requests.push({ path, method: req.method ?? "", body, target: url.searchParams.get("event_id") ?? "" });
    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    switch (path) {
      case "/v1/api-keys/get-self":
        if (fault === "redirect") {
          res.writeHead(302, { location: "/sink" });
          res.end();
          return;
        }
        reply({ id: keyId, scope: { type: "calendar", calendar }, calendar: fault === "calendar" ? { ...calendar, id: "cal-other" } : calendar });
        return;
      case "/v1/events/create":
        create = body;
        reply(fault === "create" ? {} : { id: eventId });
        return;
      case getPath:
        if (cancelled && fault !== "deleted") {
          reply({}, 404);
          return;
        }
        reply({
          ...create,
          id: fault === "wrong-event" ? "evt-different" : eventId,
          access: "manage",
          calendar_id: calendar.id,
          created_by_api_key_id: keyId,
          url: `https://luma.com/${slug}`,
          max_capacity: create.max_capacity ?? null,
          registration_open: create.registration_open ?? true,
          guest_counts: {
            approved: empty,
            pending_approval: fault === "guest" || (fault === "new-guest" && cancellationRequested) ? { guests: 1, tickets: 1 } : empty,
            waitlist: empty, invited: empty, declined: empty, checked_in: empty,
          },
          hosts: [{ email: "host-should-not-be-output@example.test" }],
        });
        return;
      case "/v1/events/ticket-types/list":
        if (url.searchParams.get("include_hidden") !== "true") {
          reply({}, 400);
          return;
        }
        reply({ entries: [{ type: "free", require_approval: fault !== "approval" }] });
        return;
      case requestPath:
        cancellationRequested = true;
        reply({ cancellation_token: "synthetic-cancellation-token", guest_count: 0, is_paid: fault === "paid" });
        return;
      case confirmPath:
        cancelled = fault !== "cancel";
        reply({}, cancelled ? 200 : 503);
        return;
      default:
        reply({}, 501);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");
  const originalFetch = globalThis.fetch;
  const observed: string[] = [];
  const errors: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://public-api.luma.com");
    expect(new Headers(init.headers).get("x-luma-api-key")).toBe(env.LUMA_API_KEY);
    return originalFetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
  });
  try {
    const exit = await runCli({
      argv: ["luma-event-fixture", "--fixture", fixture, "--seats", variant, ...flags], env,
      stdout: value => observed.push(value), stderr: value => errors.push(value),
    });
    return { exit, output: observed.join("\n"), error: errors.join("\n"), requests, cancelled, create };
  } finally {
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it.each([{ seats: "available", cap: 2 }, { seats: "full", cap: 0 }])("checks and cancels the private $seats seat fixture", async ({ seats, cap }) => {
  const run = await runFixture(seats);
  expect(run.exit, run.error).toBe(0);
  expect(JSON.parse(run.output)).toMatchObject({ caseId: "LT-EXT-01", ok: true, cancelled: true, approvedExternalCap: cap });
  expect(run.create).toMatchObject({
    slug, visibility: "private", show_guest_list: false, registration_open: false, reminders_disabled: true,
    ticket_types: [{ type: "free", require_approval: true }],
    ...(cap > 0 ? { max_capacity: cap } : { registration_open: false }),
  });
  expect(run.requests.map(r => r.path)).toEqual([
    "/v1/api-keys/get-self", "/v1/events/create", getPath, "/v1/events/ticket-types/list", requestPath, getPath, confirmPath, getPath,
  ]);
  expect(run.requests.filter(r => r.path === getPath).map(r => r.target)).toEqual([eventId, eventId, eventId]);
  expect(run.requests.find(r => r.path === confirmPath)?.body).toEqual({ event_id: eventId, cancellation_token: "synthetic-cancellation-token" });
  for (const privateValue of [eventId, keyId, slug, env.LUMA_API_KEY, "synthetic-cancellation-token", "host-should-not-be-output"]) {
    expect(run.output).not.toContain(privateValue);
  }
});

it.each(["calendar", "create", "approval", "guest", "new-guest", "wrong-event", "paid", "cancel", "deleted", "redirect"] as const)("does not report acceptance for a %s fault", async fault => {
  const run = await runFixture("available", fault);
  expect(run.exit, run.error).toBe(1);
  const receipt = JSON.parse(run.output);
  expect(receipt).toMatchObject({ caseId: "LT-EXT-01", ok: false });
  if (fault === "calendar" || fault === "redirect") expect(run.requests).toHaveLength(1);
  if (fault === "create") {
    expect(receipt).toMatchObject({ fixture: slug, cleanup: "manual_required" });
    expect(run.requests.filter(r => r.method === "POST")).toHaveLength(1);
  }
  if (fault === "approval") expect(run.cancelled).toBe(true);
  if (fault === "guest" || fault === "wrong-event") expect(run.requests.some(r => r.path === requestPath)).toBe(false);
  if (fault === "paid" || fault === "new-guest") expect(run.requests.some(r => r.path === confirmPath)).toBe(false);
  if (fault === "cancel" || fault === "deleted") expect(receipt).toMatchObject({ fixture: slug, cleanup: "manual_required" });
});

it.each([
  { flags: ["--calendar-fixture", "--dry-run"], exit: 0 },
  { flags: ["--calendar-fixture", "--skip-network"], exit: 0 },
  { flags: ["--help"], exit: 0 },
  { flags: [], exit: 1 },
])("requires explicit live fixture intent with flags $flags", async ({ flags, exit }) => {
  const run = await runFixture("available", "none", flags);
  expect(run.requests).toEqual([]);
  expect(run.exit).toBe(exit);
});
