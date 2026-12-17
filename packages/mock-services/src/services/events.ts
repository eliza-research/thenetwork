import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import { getLayer2State, type SeedCity, type SeedEvent, type SeedEventGuest } from "../seeds/index.ts";

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  if (s === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
  if (s === "sf" || s.includes("san francisco")) return "sf";
  if (s === "la" || s.includes("los angeles")) return "la";
  if (s === "chicago" || s === "chi") return "chicago";
  if (s === "miami" || s === "mia") return "miami";
  return "";
}

function cityDisplayName(city: SeedCity): string {
  if (city === "nyc") return "New York";
  if (city === "sf") return "San Francisco";
  if (city === "chicago") return "Chicago";
  if (city === "miami") return "Miami";
  return "Los Angeles";
}

function toLumaEventEntry(ev: SeedEvent) {
  return {
    api_id: ev.id,
    event: {
      api_id: ev.id,
      name: ev.title,
      description: ev.description,
      url: ev.url,
      start_at: new Date(ev.startsAtMs).toISOString(),
      end_at: new Date(ev.endsAtMs).toISOString(),
      timezone:
        ev.city === "nyc" || ev.city === "miami"
          ? "America/New_York"
          : ev.city === "chicago"
            ? "America/Chicago"
            : "America/Los_Angeles",
      geo_address_info: {
        city: cityDisplayName(ev.city),
        full_address: `${ev.venueName}, ${ev.venueAddress}`,
        address: ev.venueAddress,
      },
      audience_ceiling: ev.audienceCeiling,
      vetted_all_ages: ev.vettedAllAges,
    },
  };
}

export async function registerLumaGuest(
  ctx: ServiceContext,
  ev: SeedEvent,
  input: {
    firstName: string;
    fullName: string;
    email: string;
    phone?: string;
    registrationAnswers?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly answer: string }>;
  },
): Promise<{ guest: SeedEventGuest; webhookTriggered: string[] }> {
  const nowMs = ctx.registry.clock.now();
  const guest: SeedEventGuest = {
    id: ctx.registry.nextId(ctx.state, "gst"),
    eventId: ev.id,
    firstName: input.firstName,
    fullName: input.fullName,
    email: input.email,
    ...(input.phone ? { phone: input.phone } : {}),
    status: "pending_approval",
    registrationAnswers: input.registrationAnswers ?? [],
    registeredAtMs: nowMs,
  };
  ev.guests.push(guest);

  const deliveries = await ctx.webhooks.dispatch(ctx.state, "luma", "guest.registered", {
    type: "guest.registered",
    data: {
      api_id: guest.id,
      event_api_id: ev.id,
      event_name: ev.title,
      city: ev.city,
      name: guest.fullName,
      first_name: guest.firstName,
      email: guest.email,
      phone_number: guest.phone ?? null,
      approval_status: guest.status,
      registration_answers: guest.registrationAnswers,
      registered_at: new Date(guest.registeredAtMs).toISOString(),
    },
  });

  return {
    guest,
    webhookTriggered: deliveries.map((d) => `${d.service}:${d.eventType}:${d.deliveryId}`),
  };
}

export async function handleEventsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  if (!path.startsWith("/events/")) return null;

  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  const rlService = path.startsWith("/events/luma") ? "luma" : "events";
  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    rlService,
    `${method}:${path}`,
    path,
    nowMs,
    { limit: 120, windowMs: 60_000 },
  );
  if (!rl.result.allowed) {
    return {
      service: rlService,
      response: jsonResponse(
        { error: "rate_limit_exceeded", retryAfterSec: rl.result.retryAfterSec },
        429,
        { "retry-after": String(rl.result.retryAfterSec) },
      ),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  // ── 1. Meetup GraphQL (/events/meetup/gql-ext or /events/meetup/gql) ────
  if ((path === "/events/meetup/gql-ext" || path === "/events/meetup/gql") && method === "POST") {
    const body = await parseJsonBody(req);
    const query = strField(body, "query", "");
    const variables = (body.variables && typeof body.variables === "object"
      ? (body.variables as Record<string, unknown>)
      : {}) as Record<string, unknown>;

    if (query.includes("PollEventRsvps") || /\bevent\s*\(/.test(query) || query.includes("rsvps")) {
      const eventId = strField(variables, "eventId", "") || strField(variables, "id", "");
      const ev = eventId ? l2.events.get(eventId) : undefined;
      if (!ev || ev.site !== "meetup") {
        return {
          service: "events",
          response: jsonResponse({ data: { event: null } }),
          requestSummary: { site: "meetup", op: "PollEventRsvps", eventId },
        };
      }
      return {
        service: "events",
        response: jsonResponse({
          data: {
            event: {
              id: ev.id,
              status: "PUBLISHED",
              rsvps: {
                edges: ev.guests.map((g) => ({
                  node: {
                    id: g.id,
                    status: g.status === "declined" ? "NO" : g.status === "waitlist" ? "WAITLIST" : "YES",
                    updated: new Date(g.registeredAtMs).toISOString(),
                    member: {
                      id: g.id,
                      name: g.fullName,
                    },
                    answer: g.registrationAnswers[0]
                      ? { text: g.registrationAnswers[0].answer }
                      : null,
                  },
                })),
              },
            },
          },
        }),
        requestSummary: { site: "meetup", op: "PollEventRsvps", eventId },
        responseSummary: { rsvps: ev.guests.length },
      };
    }

    if (query.toLowerCase().includes("createevent")) {
      const input = (variables.input && typeof variables.input === "object"
        ? (variables.input as Record<string, unknown>)
        : variables) as Record<string, unknown>;
      const city = normalizeCity(strField(input, "city", "nyc")) || "nyc";
      const id = ctx.registry.nextId(ctx.state, "ev_mu");
      const created: SeedEvent = {
        id,
        site: "meetup",
        city,
        title: strField(input, "title", "Community Meetup"),
        description: strField(input, "description", "Hosted community gathering."),
        venueName: strField(input, "venueName", "Neighborhood Commons"),
        venueAddress: strField(input, "venueAddress", cityDisplayName(city)),
        neighborhood: strField(input, "neighborhood", "Downtown"),
        startsAtMs: nowMs + 72 * 3_600_000,
        endsAtMs: nowMs + 74 * 3_600_000,
        priceCents: numField(input, "priceCents", 0),
        audienceCeiling: "adult_18",
        vettedAllAges: false,
        url: `${ctx.baseUrl}/web/events/meetup/events/${id}`,
        tags: ["meetup", "created"],
        guests: [],
      };
      l2.events.set(id, created);
      if (ctx.state.livingWorld.isEnabled()) {
        ctx.state.livingWorld.onEventPublished({
          site: "meetup",
          eventId: id,
          city,
          title: created.title,
          nowMs,
        });
      }
      return {
        service: "events",
        response: jsonResponse({
          data: {
            createEvent: {
              event: {
                id: created.id,
                title: created.title,
                eventUrl: created.url,
                status: "PUBLISHED",
                maxTickets: 10,
                dateTime: new Date(created.startsAtMs).toISOString(),
              },
              errors: [],
            },
          },
        }),
        requestSummary: { site: "meetup", op: "createEvent", id },
      };
    }

    if (query.toLowerCase().includes("cancelevent")) {
      const input = (variables.input && typeof variables.input === "object"
        ? (variables.input as Record<string, unknown>)
        : variables) as Record<string, unknown>;
      const eventId = strField(input, "eventId", "") || strField(input, "id", "") || strField(variables, "eventId", "");
      const ev = eventId ? l2.events.get(eventId) : undefined;
      if (!ev || ev.site !== "meetup") {
        return {
          service: "events",
          response: jsonResponse({
            data: {
              cancelEvent: {
                event: null,
                errors: [{ code: "EVENT_NOT_FOUND", message: `Event ${eventId} not found` }],
              },
            },
          }),
          requestSummary: { site: "meetup", op: "cancelEvent", eventId },
        };
      }
      l2.events.delete(ev.id);
      return {
        service: "events",
        response: jsonResponse({
          data: {
            cancelEvent: {
              event: {
                id: ev.id,
                title: ev.title,
                status: "CANCELLED",
              },
              errors: [],
            },
          },
        }),
        requestSummary: { site: "meetup", op: "cancelEvent", eventId: ev.id },
      };
    }

    const filterObj = (variables.filter && typeof variables.filter === "object" && !Array.isArray(variables.filter)
      ? (variables.filter as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const qText = (
      strField(filterObj, "query", "") ||
      strField(variables, "query", "") ||
      strField(variables, "keywords", "") ||
      strField(variables, "filterQuery", "")
    )
      .trim()
      .toLowerCase();
    const cityFilter = normalizeCity(strField(filterObj, "city", "") || strField(variables, "city", ""));
    const lat = numField(filterObj, "lat", 0) || numField(variables, "lat", 0);
    const lon = numField(filterObj, "lon", 0) || numField(variables, "lon", 0);
    const inferredCity: SeedCity | "" =
      cityFilter ||
      (lat > 41 && lon < -85
        ? "chicago"
        : lat > 40
          ? "nyc"
          : lat > 37
            ? "sf"
            : lat > 33
              ? "la"
              : lat > 24 && lat < 28
                ? "miami"
                : "");
    const firstLimit = Math.max(
      1,
      Math.min(
        50,
        numField(variables, "first", 0) ||
          numField((variables.input && typeof variables.input === "object" ? (variables.input as Record<string, unknown>) : {}), "first", 0) ||
          25,
      ),
    );

    const matched = [...l2.events.values()]
      .filter((e) => e.site === "meetup")
      .filter((e) => (!inferredCity || e.city === inferredCity))
      .filter((e) => {
        if (!qText) return true;
        const hay = `${e.title} ${e.description} ${e.neighborhood} ${e.tags.join(" ")}`.toLowerCase();
        return qText.split(/\s+/).every((tok) => hay.includes(tok));
      })
      .slice(0, firstLimit);

    if (query.includes("eventSearch")) {
      const eventSearchEdges = matched.map((e, i) => ({
        node: {
          id: e.id,
          title: e.title,
          eventUrl: e.url,
          dateTime: new Date(e.startsAtMs).toISOString(),
          description: e.description,
          rsvps: { totalCount: Math.max(e.guests.length, 18 + i * 4) },
          group: {
            name: `${cityDisplayName(e.city)} Builders Club`,
            urlname: `${e.city}-builders`,
            city: cityDisplayName(e.city),
          },
          venue: {
            name: e.venueName,
            city: cityDisplayName(e.city),
            address: e.venueAddress,
          },
          isFree: e.priceCents === 0,
        },
      }));
      return {
        service: "events",
        response: jsonResponse({ data: { eventSearch: { count: eventSearchEdges.length, edges: eventSearchEdges } } }),
        requestSummary: { site: "meetup", op: "eventSearch", city: inferredCity, qText, lat, lon },
        responseSummary: { count: eventSearchEdges.length },
      };
    }

    const edges = matched.map((e) => ({
      node: {
        result: {
          id: e.id,
          title: e.title,
          eventUrl: e.url,
          dateTime: new Date(e.startsAtMs).toISOString(),
          description: e.description,
          venue: {
            name: e.venueName,
            city: cityDisplayName(e.city),
            address: e.venueAddress,
          },
          going: e.guests.length + 18,
          isFree: e.priceCents === 0,
        },
      },
    }));

    return {
      service: "events",
      response: jsonResponse({ data: { keywordSearch: { count: edges.length, edges } } }),
      requestSummary: { site: "meetup", op: "keywordSearch", city: inferredCity, qText, lat, lon },
      responseSummary: { count: edges.length },
    };
  }

  if (path === "/events/meetup/rsvp" && method === "POST") {
    const body = await parseJsonBody(req);
    const eventId = strField(body, "eventId", "");
    const ev = l2.events.get(eventId);
    if (!ev || ev.site !== "meetup") {
      return {
        service: "events",
        response: jsonResponse({ error: "event_not_found", eventId }, 404),
      };
    }
    const fullName = strField(body, "fullName", "Member");
    const guest: SeedEventGuest = {
      id: ctx.registry.nextId(ctx.state, "mu_rsvp"),
      eventId: ev.id,
      firstName: fullName.split(/\s+/)[0] ?? "Member",
      fullName,
      email: strField(body, "email", "member@ntwrk.local"),
      status: "approved",
      registrationAnswers: [],
      registeredAtMs: nowMs,
    };
    ev.guests.push(guest);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "events", "rsvp.created", {
      type: "rsvp.created",
      site: "meetup",
      eventId: ev.id,
      guest,
    });
    return {
      service: "events",
      response: jsonResponse({ ok: true, rsvp: guest }, 201),
      requestSummary: { site: "meetup", op: "rsvp", eventId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 2. Luma API (/events/luma/v1/*) ─────────────────────────────────────
  if (
    (path === "/events/luma/v1/calendars/events/list" ||
      path === "/events/luma/v1/organizations/events/list" ||
      path === "/events/luma/v1/calendar/list-events" ||
      path === "/events/luma/v1/events/list") &&
    method === "GET"
  ) {
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const calendarId = url.searchParams.get("calendar_api_id") ?? "";
    const limitParam = Number(url.searchParams.get("pagination_limit") ?? "50") || 50;
    const entries = [...l2.events.values()]
      .filter((e) => e.site === "luma")
      .filter((e) => (!city || e.city === city))
      .filter((e) => (!calendarId || e.calendarId === calendarId))
      .slice(0, Math.max(1, Math.min(100, limitParam)))
      .map(toLumaEventEntry);
    return {
      service: "luma",
      response: jsonResponse({ entries, has_more: false }),
      requestSummary: { site: "luma", op: "list-events", city },
      responseSummary: { count: entries.length },
    };
  }

  if (path === "/events/luma/v1/events/cancel/request" && method === "POST") {
    const body = await parseJsonBody(req);
    const eventId = strField(body, "event_id", "") || strField(body, "event_api_id", "");
    if (!eventId) {
      return { service: "luma", response: jsonResponse({ error: "event_id is required" }, 400) };
    }
    const token = ctx.registry.nextId(ctx.state, "luma_ctok");
    const expiresAt = new Date(nowMs + 15 * 60_000).toISOString();
    ctx.state.opsRecords.set(token, {
      id: token,
      provider: "luma",
      kind: "cancel_token",
      payload: { event_id: eventId, cancellation_token: token, expires_at: expiresAt },
      createdAtMs: nowMs,
    });
    return {
      service: "luma",
      response: jsonResponse({ event_id: eventId, cancellation_token: token, expires_at: expiresAt }, 200),
      requestSummary: { site: "luma", op: "cancel.request", eventId },
      responseSummary: { cancellation_token: token },
    };
  }

  if (path === "/events/luma/v1/events/cancel" && method === "POST") {
    const body = await parseJsonBody(req);
    const eventId = strField(body, "event_id", "") || strField(body, "event_api_id", "");
    const token = strField(body, "cancellation_token", "");
    const shouldRefund = body.should_refund === true;
    if (!eventId) {
      return { service: "luma", response: jsonResponse({ error: "event_id is required" }, 400) };
    }
    if (token) {
      const tokenRec = ctx.state.opsRecords.get(token);
      if (!tokenRec || tokenRec.provider !== "luma" || tokenRec.kind !== "cancel_token" || tokenRec.payload.event_id !== eventId) {
        return { service: "luma", response: jsonResponse({ error: "invalid_cancellation_token", event_id: eventId }, 400) };
      }
      ctx.state.opsRecords.delete(token);
    }
    l2.events.delete(eventId);
    return {
      service: "luma",
      response: jsonResponse({ ok: true, event_id: eventId, status: "cancelled", should_refund: shouldRefund }, 200),
      requestSummary: { site: "luma", op: "cancel", eventId, hasToken: Boolean(token) },
      responseSummary: { event_id: eventId, status: "cancelled" },
    };
  }

  if (path === "/events/luma/v1/events/create" && method === "POST") {
    const body = await parseJsonBody(req);
    const city = normalizeCity(strField(body, "city", "nyc")) || "nyc";
    const id = ctx.registry.nextId(ctx.state, "evt_luma");
    const startsAtMs = body.start_at ? Date.parse(strField(body, "start_at", "")) || nowMs + 48 * 3_600_000 : nowMs + 48 * 3_600_000;
    const endsAtMs = body.end_at ? Date.parse(strField(body, "end_at", "")) || startsAtMs + 7_200_000 : startsAtMs + 7_200_000;
    const ev: SeedEvent = {
      id,
      site: "luma",
      city,
      title: strField(body, "name", "The Network Gathering"),
      description: strField(body, "description", "Hosted community event."),
      venueName: strField(body, "venue_name", "Community Space"),
      venueAddress: strField(body, "address", cityDisplayName(city)),
      neighborhood: strField(body, "neighborhood", "SoHo"),
      startsAtMs,
      endsAtMs,
      priceCents: numField(body, "price_cents", 0),
      audienceCeiling: "adult_18",
      vettedAllAges: false,
      calendarId: strField(body, "calendar_api_id", `cal_${city}_network`),
      url: `${ctx.baseUrl}/web/events/luma/e/${id}`,
      tags: ["luma", "created"],
      guests: [],
    };
    l2.events.set(id, ev);
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onEventPublished({
        site: "luma",
        eventId: id,
        city,
        title: ev.title,
        nowMs,
      });
    }
    return {
      service: "luma",
      response: jsonResponse({ api_id: id, event: toLumaEventEntry(ev).event }, 201),
      requestSummary: { site: "luma", op: "create", id },
    };
  }

  if (path === "/events/luma/v1/events/guests/get" && method === "GET") {
    const eventId = url.searchParams.get("event_id") ?? url.searchParams.get("event_api_id") ?? "";
    const guestId = url.searchParams.get("id") ?? url.searchParams.get("guest_id") ?? url.searchParams.get("guest_api_id") ?? "";
    const ev = eventId ? l2.events.get(eventId) : undefined;
    const candidates = ev ? ev.guests : [...l2.events.values()].flatMap((e) => e.guests);
    const found = candidates.find((g) => g.id === guestId || g.email === guestId);
    if (!found) {
      return {
        service: "luma",
        response: jsonResponse({ error: "guest_not_found", eventId, guestId }, 404),
      };
    }
    const answers = found.registrationAnswers.map((a) => ({
      question_id: a.id,
      question_type: "text",
      label: a.label,
      value: a.answer,
      answer: a.answer,
    }));
    return {
      service: "luma",
      response: jsonResponse({
        id: found.id,
        api_id: found.id,
        event_id: found.eventId,
        approval_status: found.status,
        phone_number: found.phone ?? null,
        user_first_name: found.firstName,
        user_name: found.fullName,
        registration_answers: answers,
        guest: {
          id: found.id,
          api_id: found.id,
          event_api_id: found.eventId,
          event_id: found.eventId,
          name: found.fullName,
          first_name: found.firstName,
          user_name: found.fullName,
          user_first_name: found.firstName,
          email: found.email,
          phone_number: found.phone ?? null,
          status: found.status,
          approval_status: found.status,
          custom_answers: answers,
          registration_answers: answers,
        },
      }),
      requestSummary: { site: "luma", op: "guests.get", guestId },
    };
  }

  if (path === "/events/luma/v1/events/guests/update-status" && method === "POST") {
    const body = await parseJsonBody(req);
    const eventId = strField(body, "event_api_id", "") || strField(body, "event_id", "");
    const guestId = strField(body, "guest_id", "") || strField(body, "guest_api_id", "") || strField(body, "id", "");
    const status = strField(body, "status", "approved") as SeedEventGuest["status"];
    const ev = l2.events.get(eventId);
    if (!ev) {
      return { service: "luma", response: jsonResponse({ error: "event_not_found", eventId }, 404) };
    }
    const idx = ev.guests.findIndex((g) => g.id === guestId);
    if (idx < 0) {
      return { service: "luma", response: jsonResponse({ error: "guest_not_found", guestId }, 404) };
    }
    const updated: SeedEventGuest = { ...ev.guests[idx]!, status };
    ev.guests[idx] = updated;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "luma", "guest.updated", {
      type: "guest.updated",
      data: {
        api_id: updated.id,
        event_api_id: eventId,
        approval_status: updated.status,
        email: updated.email,
        name: updated.fullName,
      },
    });
    return {
      service: "luma",
      response: jsonResponse({
        ok: true,
        event_id: eventId,
        guest_id: guestId,
        approval_status: updated.status,
        guest: updated,
      }),
      requestSummary: { site: "luma", op: "guests.update-status", guestId, status },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/events/luma/v1/events/rsvp" && method === "POST") {
    const body = await parseJsonBody(req);
    const eventId = strField(body, "event_api_id", "") || strField(body, "event_id", "") || strField(body, "eventId", "");
    const ev = l2.events.get(eventId);
    if (!ev || ev.site !== "luma") {
      return { service: "luma", response: jsonResponse({ error: "event_not_found", eventId }, 404) };
    }
    const fullName = strField(body, "name", "") || strField(body, "fullName", "Guest Member");
    const firstName = strField(body, "first_name", "") || fullName.split(/\s+/)[0] || "Guest";
    const email = strField(body, "email", "guest@ntwrk.local");
    const phone = strField(body, "phone", "") || strField(body, "phone_number", "") || undefined;
    const answers = Array.isArray(body.registration_answers)
      ? body.registration_answers.map((a, idx) => {
          const rec = (a && typeof a === "object" ? (a as Record<string, unknown>) : {}) as Record<string, unknown>;
          return {
            id: strField(rec, "id", `q_${idx}`),
            label: strField(rec, "label", `Question ${idx + 1}`),
            answer: strField(rec, "answer", ""),
          };
        })
      : [];

    const { guest, webhookTriggered } = await registerLumaGuest(ctx, ev, {
      firstName,
      fullName,
      email,
      phone,
      registrationAnswers: answers,
    });

    return {
      service: "luma",
      response: jsonResponse({ ok: true, guest, event_api_id: ev.id }, 201),
      requestSummary: { site: "luma", op: "rsvp", eventId },
      webhookTriggered,
    };
  }

  // ── 3. Eventbrite v3 Organization Events & Orders (NO dead /events/search/)
  const ebOrgMatch = /^\/events\/eventbrite\/v3\/organizations\/([^/]+)\/events\/?$/.exec(path);
  if (ebOrgMatch && method === "GET") {
    const orgId = decodeURIComponent(ebOrgMatch[1]!);
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const pageSizeRaw = Number.parseInt(url.searchParams.get("page_size") ?? "", 10);
    const pageSize = Number.isFinite(pageSizeRaw) ? Math.min(50, Math.max(1, pageSizeRaw)) : 50;
    let page = Number.parseInt(url.searchParams.get("page") ?? "", 10);
    if (!Number.isFinite(page) || page < 1) page = 1;
    const continuationParam = url.searchParams.get("continuation");
    if (continuationParam) {
      try {
        const decoded = JSON.parse(Buffer.from(continuationParam, "base64url").toString("utf8")) as {
          page?: unknown;
        };
        if (typeof decoded.page === "number" && decoded.page >= 1) page = Math.floor(decoded.page);
      } catch {
        // Ignore an invalid continuation token and serve the requested page.
      }
    }
    const allEvents = [...l2.events.values()]
      .filter((e) => e.site === "eventbrite")
      .filter((e) => orgId === "all" || e.orgId === orgId)
      .filter((e) => (!city || e.city === city))
      .map((e) => ({
        id: e.id,
        name: { text: e.title, html: e.title },
        description: { text: e.description, html: `<p>${e.description}</p>` },
        url: e.url,
        start: { utc: new Date(e.startsAtMs).toISOString(), local: new Date(e.startsAtMs).toISOString() },
        end: { utc: new Date(e.endsAtMs).toISOString(), local: new Date(e.endsAtMs).toISOString() },
        is_free: e.priceCents === 0,
        organization_id: e.orgId ?? orgId,
        venue: {
          name: e.venueName,
          address: { localized_address_display: e.venueAddress, city: cityDisplayName(e.city) },
        },
      }));
    return {
      service: "events",
      response: jsonResponse({
        pagination: {
        object_count: allEvents.length,
        page_number: page,
        page_size: pageSize,
        page_count: Math.max(1, Math.ceil(allEvents.length / pageSize)),
        ...(page * pageSize < allEvents.length
          ? { continuation: Buffer.from(JSON.stringify({ page: page + 1 })).toString("base64url") }
          : {}),
        has_more_items: page * pageSize < allEvents.length,
      },
      events: allEvents.slice((page - 1) * pageSize, page * pageSize),
      }),
      requestSummary: { site: "eventbrite", op: "org_events", orgId },
      responseSummary: { count: allEvents.length },
    };
  }
  if (ebOrgMatch && method === "POST") {
    const orgId = decodeURIComponent(ebOrgMatch[1]!);
    const body = await parseJsonBody(req);
    const evInput =
      body.event && typeof body.event === "object" && !Array.isArray(body.event)
        ? (body.event as Record<string, unknown>)
        : body;
    const nameObj =
      evInput.name && typeof evInput.name === "object" && !Array.isArray(evInput.name)
        ? (evInput.name as Record<string, unknown>)
        : undefined;
    const title = (nameObj ? strField(nameObj, "html") || strField(nameObj, "text") : "") || strField(evInput, "name") || strField(body, "title", "Eventbrite Gathering");
    const city = normalizeCity(strField(evInput, "city") || strField(body, "city", "nyc")) || "nyc";
    const id = ctx.registry.nextId(ctx.state, "evt_eb");
    const created: SeedEvent = {
      id,
      site: "eventbrite",
      city,
      title,
      description: strField(evInput, "description") || strField(body, "description", "Hosted community event."),
      venueName: strField(body, "venueName", "Neighborhood Hall"),
      venueAddress: strField(body, "venueAddress", cityDisplayName(city)),
      neighborhood: strField(body, "neighborhood", "Downtown"),
      startsAtMs: nowMs + 48 * 3_600_000,
      endsAtMs: nowMs + 50 * 3_600_000,
      priceCents: numField(body, "priceCents", 0),
      audienceCeiling: "adult_18",
      vettedAllAges: false,
      orgId,
      url: `${ctx.baseUrl}/web/events/eventbrite/e/${id}`,
      tags: ["eventbrite", "created"],
      guests: [],
    };
    l2.events.set(id, created);
    return {
      service: "events",
      response: jsonResponse({ id, name: { text: created.title, html: created.title }, organization_id: orgId, url: created.url, event: created }, 201),
      requestSummary: { site: "eventbrite", op: "create_event", orgId },
    };
  }

  const ebOrderMatch = /^\/events\/eventbrite\/v3\/events\/([^/]+)\/orders\/?$/.exec(path);
  if (ebOrderMatch && method === "POST") {
    const eventId = decodeURIComponent(ebOrderMatch[1]!);
    const ev = l2.events.get(eventId);
    if (!ev || ev.site !== "eventbrite") {
      return { service: "events", response: jsonResponse({ error: "event_not_found", eventId }, 404) };
    }
    const body = await parseJsonBody(req);
    const fullName = strField(body, "name", "Ticket Holder");
    const guest: SeedEventGuest = {
      id: ctx.registry.nextId(ctx.state, "eb_ord"),
      eventId: ev.id,
      firstName: fullName.split(/\s+/)[0] ?? "Ticket",
      fullName,
      email: strField(body, "email", "guest@ntwrk.local"),
      status: "approved",
      registrationAnswers: [],
      registeredAtMs: nowMs,
    };
    ev.guests.push(guest);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "events", "order.placed", {
      type: "order.placed",
      site: "eventbrite",
      eventId: ev.id,
      orderId: guest.id,
      guest,
    });
    return {
      service: "events",
      response: jsonResponse({ ok: true, order: { id: guest.id, event_id: ev.id, status: "placed" } }, 201),
      requestSummary: { site: "eventbrite", op: "order", eventId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/events/partiful/v1/events" && method === "GET") {
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const events = [...l2.events.values()]
      .filter((e) => e.site === "partiful")
      .filter((e) => (!city || e.city === city));
    return {
      service: "events",
      response: jsonResponse({ events, total: events.length }),
      requestSummary: { site: "partiful", op: "list", city },
      responseSummary: { count: events.length },
    };
  }
  if (path === "/events/partiful/v1/events" && method === "POST") {
    const body = await parseJsonBody(req);
    const city = normalizeCity(strField(body, "city", "nyc")) || "nyc";
    const id = ctx.registry.nextId(ctx.state, "evt_pf");
    const created: SeedEvent = {
      id,
      site: "partiful",
      city,
      title: strField(body, "title") || strField(body, "name", "Partiful Hangout"),
      description: strField(body, "description", "Hosted social hangout."),
      venueName: strField(body, "venueName", "Neighborhood Spot"),
      venueAddress: strField(body, "venueAddress", cityDisplayName(city)),
      neighborhood: strField(body, "neighborhood", "Downtown"),
      startsAtMs: nowMs + 48 * 3_600_000,
      endsAtMs: nowMs + 51 * 3_600_000,
      priceCents: 0,
      audienceCeiling: "adult_18",
      vettedAllAges: false,
      url: `${ctx.baseUrl}/web/events/partiful/e/${id}`,
      tags: ["partiful", "created"],
      guests: [],
    };
    l2.events.set(id, created);
    return {
      service: "events",
      response: jsonResponse({ ok: true, id, event: created }, 201),
      requestSummary: { site: "partiful", op: "create", id },
    };
  }

  const partifulGet = /^\/events\/partiful\/v1\/events\/([^/]+)$/.exec(path);
  if (partifulGet && method === "GET") {
    const id = decodeURIComponent(partifulGet[1]!);
    const ev = l2.events.get(id);
    if (!ev || ev.site !== "partiful") {
      return { service: "events", response: jsonResponse({ error: "event_not_found", id }, 404) };
    }
    return {
      service: "events",
      response: jsonResponse({ event: ev }),
      requestSummary: { site: "partiful", op: "get", id },
    };
  }

  const partifulRsvp = /^\/events\/partiful\/v1\/events\/([^/]+)\/rsvp$/.exec(path);
  if (partifulRsvp && method === "POST") {
    const id = decodeURIComponent(partifulRsvp[1]!);
    const ev = l2.events.get(id);
    if (!ev || ev.site !== "partiful") {
      return { service: "events", response: jsonResponse({ error: "event_not_found", id }, 404) };
    }
    const body = await parseJsonBody(req);
    const fullName = strField(body, "name", "Partiful Guest");
    const guest: SeedEventGuest = {
      id: ctx.registry.nextId(ctx.state, "pf_rsvp"),
      eventId: ev.id,
      firstName: fullName.split(/\s+/)[0] ?? "Guest",
      fullName,
      email: strField(body, "email", "guest@ntwrk.local"),
      phone: strField(body, "phone", "") || undefined,
      status: "approved",
      registrationAnswers: [],
      registeredAtMs: nowMs,
    };
    ev.guests.push(guest);
    const responseStatus = strField(body, "status", "going");
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "events", "rsvp.created", {
      type: "rsvp.created",
      site: "partiful",
      eventId: ev.id,
      response: responseStatus,
      guest,
    });
    return {
      service: "events",
      response: jsonResponse({ ok: true, rsvp: guest, response: responseStatus }, 201),
      requestSummary: { site: "partiful", op: "rsvp", id },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 5. Municipal Parks Open Data (/events/parks/:city, w3wp-dpdi schema) ─
  const parksMatch = /^\/events\/parks\/([^/]+)\/?$/.exec(path);
  if (parksMatch && method === "GET") {
    const city = normalizeCity(decodeURIComponent(parksMatch[1]!));
    const cityCoords: Readonly<Record<string, string>> = {
      nyc: "40.7308, -73.9973",
      sf: "37.7694, -122.4862",
      la: "34.0837, -118.2702",
    };
    const events = [...l2.events.values()]
      .filter((e) => e.site === "parks")
      .filter((e) => (!city || e.city === city))
      .map((e, i) => {
        const startIso = new Date(e.startsAtMs).toISOString();
        const endIso = new Date(e.endsAtMs).toISOString();
        const guid = String(900_000 + ctx.state.seed * 100 + i + 1);
        const slug = e.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || `park-event-${i + 1}`;
        const datePath = startIso.slice(0, 10).replaceAll("-", "/");
        const officialUrl = e.city === "nyc" ? `https://www.nycgovparks.org/events/${datePath}/${slug}` : e.url;
        return {
          guid,
          link: { url: officialUrl },
          event_id: e.id,
          title: e.title,
          description: e.description,
          location: e.venueName,
          parknames: e.venueName,
          location_description: `${e.venueAddress} (${e.neighborhood})`,
          starttime: startIso.replace(/Z$/, ""),
          endtime: endIso.replace(/Z$/, ""),
          date: startIso.slice(0, 10),
          start_time: startIso.slice(11, 16),
          end_time: endIso.slice(11, 16),
          cost_free: e.priceCents === 0 ? "1" : "0",
          categories: e.tags.join("|"),
          coordinates: cityCoords[e.city] ?? cityCoords.nyc,
          all_ages: e.vettedAllAges,
          city: e.city,
          url: officialUrl,
        };
      });
    return {
      service: "events",
      response: jsonResponse(events),
      requestSummary: { site: "parks", city },
      responseSummary: { count: events.length },
    };
  }

  return null;
}
