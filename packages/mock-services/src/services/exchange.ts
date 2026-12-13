import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import {
  getLayer2State,
  type SeedCity,
  type SeedExchangeAction,
  type SeedExchangeListing,
} from "../seeds/index.ts";
import { onCitizenOutboundTouch, resolveCitizen } from "./citizens.ts";

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  if (s === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
  if (s === "sf" || s.includes("san francisco") || s.includes("sfbay")) return "sf";
  if (s === "la" || s.includes("los angeles")) return "la";
  if (s === "chicago" || s === "chi") return "chicago";
  if (s === "miami" || s === "mia") return "miami";
  return "";
}

function filterListings(
  listings: Iterable<SeedExchangeListing>,
  site: SeedExchangeListing["site"],
  url: URL,
): SeedExchangeListing[] {
  const city = normalizeCity(url.searchParams.get("city") ?? "");
  const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
  const noFee = url.searchParams.get("noFee") === "true" || url.searchParams.get("no_fee") === "true";
  const maxPriceDollars = Number(url.searchParams.get("maxPrice") ?? url.searchParams.get("max_price") ?? "0") || 0;
  const maxPriceCentsExplicit = Number(url.searchParams.get("maxPriceCents") ?? "0") || 0;
  const maxPriceCents = maxPriceCentsExplicit > 0 ? maxPriceCentsExplicit : maxPriceDollars > 0 ? Math.round(maxPriceDollars * 100) : 0;
  const minBeds = Number(url.searchParams.get("beds") ?? "0") || 0;
  const category = (url.searchParams.get("category") ?? "").trim().toLowerCase();
  const clCode = (url.searchParams.get("clCode") ?? "").trim().toLowerCase();

  const out: SeedExchangeListing[] = [];
  for (const item of listings) {
    if (item.site !== site) continue;
    if (city && item.city !== city) continue;
    if (noFee && !item.noFee) continue;
    if (maxPriceCents > 0 && item.priceCents > maxPriceCents) continue;
    if (minBeds > 0 && (item.beds ?? 0) < minBeds) continue;
    if (category && item.category !== category) continue;
    if (clCode && (item.clCode ?? "").toLowerCase() !== clCode) continue;
    if (q) {
      const hay = `${item.title} ${item.summary} ${item.neighborhood} ${item.tags.join(" ")}`.toLowerCase();
      if (!q.split(/\s+/).every((t) => hay.includes(t))) continue;
    }
    out.push(item);
  }
  return out;
}

export function recordCraigslistRelayEmail(
  ctx: ServiceContext,
  listing: SeedExchangeListing,
  input: { fromName: string; fromEmail: string; message: string },
): { action: SeedExchangeAction; emailId: string } {
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const action: SeedExchangeAction = {
    id: ctx.registry.nextId(ctx.state, "cl_reply"),
    listingId: listing.id,
    site: "craigslist",
    kind: "reply",
    fromName: input.fromName,
    fromEmail: input.fromEmail,
    message: input.message,
    createdAtMs: nowMs,
  };
  l2.exchangeActions.push(action);

  const emailId = ctx.registry.nextId(ctx.state, "eml");
  ctx.state.emailMessages.set(emailId, {
    id: emailId,
    provider: "agentmail",
    from: `${input.fromName} <${input.fromEmail}>`,
    to: [listing.contactEmail],
    subject: `Re: ${listing.title} (${listing.id})`,
    text: input.message,
    html: `<p>${input.message}</p><p><small>Craigslist anonymous relay for listing ${listing.id}</small></p>`,
    status: "delivered",
    opened: false,
    clicked: false,
    createdAtMs: nowMs,
  });

  return { action, emailId };
}

function listingForSite(l2: ReturnType<typeof getLayer2State>, site: string, listingId: string) {
  const listing = l2.exchangeListings.get(listingId);
  return listing && listing.site === site ? listing : undefined;
}

export async function handleExchangeRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  if (!path.startsWith("/exchange/")) return null;

  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "exchange", `${method}:${path}`, path, nowMs, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rl.result.allowed) {
    return {
      service: "exchange",
      response: jsonResponse({ ok: false, error: "rate_limit_exceeded" }, 429, {
        "retry-after": String(rl.result.retryAfterSec),
      }),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  // ── 1. StreetEasy ───────────────────────────────────────────────────────
  if (path === "/exchange/streeteasy/v1/listings" && method === "GET") {
    const listings = filterListings(l2.exchangeListings.values(), "streeteasy", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "streeteasy", listings, total: listings.length }),
      requestSummary: { site: "streeteasy", op: "listings" },
      responseSummary: { count: listings.length },
    };
  }
  if (path === "/exchange/streeteasy/v1/inquiries" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "listingId", "");
    if (!listingForSite(l2, "streeteasy", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "se_inq"),
      listingId,
      site: "streeteasy",
      kind: "inquiry",
      fromName: strField(body, "name", "Renter"),
      fromEmail: strField(body, "email", "renter@ntwrk.local"),
      message: strField(body, "message", "Interested in scheduling a tour."),
      createdAtMs: nowMs,
      status: "sent",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.inquiry", {
      type: "exchange.inquiry",
      site: "streeteasy",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, inquiry: action }, 201),
      requestSummary: { site: "streeteasy", op: "inquiry", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 2. Zillow ───────────────────────────────────────────────────────────
  if (path === "/exchange/zillow/v1/search" && method === "GET") {
    const listings = filterListings(l2.exchangeListings.values(), "zillow", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "zillow", results: listings, total: listings.length }),
      requestSummary: { site: "zillow", op: "search" },
      responseSummary: { count: listings.length },
    };
  }
  if (path === "/exchange/zillow/v1/contact" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "listingId", "");
    if (!listingForSite(l2, "zillow", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "zil_msg"),
      listingId,
      site: "zillow",
      kind: "inquiry",
      fromName: strField(body, "name", "Renter"),
      fromEmail: strField(body, "email", "renter@ntwrk.local"),
      message: strField(body, "message", "Requesting tour availability."),
      createdAtMs: nowMs,
      status: "sent",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const listing = l2.exchangeListings.get(listingId);
    const owner = listing ? resolveCitizen(ctx.state, { email: listing.contactEmail }) : undefined;
    if (owner) onCitizenOutboundTouch(ctx, { surface: "email", citizen: owner, text: action.message });
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.inquiry", {
      type: "exchange.inquiry",
      site: "zillow",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, contact: action }, 201),
      requestSummary: { site: "zillow", op: "contact", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/exchange/spareroom/v1/rooms" && method === "GET") {
    const rooms = filterListings(l2.exchangeListings.values(), "spareroom", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "spareroom", rooms, total: rooms.length }),
      requestSummary: { site: "spareroom", op: "rooms" },
      responseSummary: { count: rooms.length },
    };
  }
  if (path === "/exchange/spareroom/v1/inquiries" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "listingId", "");
    if (!listingForSite(l2, "spareroom", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "sr_inq"),
      listingId,
      site: "spareroom",
      kind: "inquiry",
      fromName: strField(body, "name", "Roommate Seeker"),
      fromEmail: strField(body, "email", "seeker@ntwrk.local"),
      message: strField(body, "message", "Hi, would love to view the room."),
      createdAtMs: nowMs,
      status: "sent",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const listing = l2.exchangeListings.get(listingId);
    const owner = listing ? resolveCitizen(ctx.state, { email: listing.contactEmail }) : undefined;
    if (owner) onCitizenOutboundTouch(ctx, { surface: "email", citizen: owner, text: action.message });
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.inquiry", {
      type: "exchange.inquiry",
      site: "spareroom",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, inquiry: action }, 201),
      requestSummary: { site: "spareroom", op: "inquiry", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/exchange/fb-marketplace/v1/items" && method === "GET") {
    const items = filterListings(l2.exchangeListings.values(), "fb-marketplace", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "fb-marketplace", items, total: items.length }),
      requestSummary: { site: "fb-marketplace", op: "items" },
      responseSummary: { count: items.length },
    };
  }
  if (path === "/exchange/fb-marketplace/v1/messages" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "listingId", "");
    if (!listingForSite(l2, "fb-marketplace", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "fbm_msg"),
      listingId,
      site: "fb-marketplace",
      kind: "message",
      fromName: strField(body, "name", "Buyer"),
      fromEmail: strField(body, "email", "buyer@ntwrk.local"),
      message: strField(body, "message", "Is this still available?"),
      createdAtMs: nowMs,
      status: "sent",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const listing = l2.exchangeListings.get(listingId);
    const owner = listing ? resolveCitizen(ctx.state, { email: listing.contactEmail }) : undefined;
    if (owner) onCitizenOutboundTouch(ctx, { surface: "email", citizen: owner, text: action.message });
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.message", {
      type: "exchange.message",
      site: "fb-marketplace",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, message: action }, 201),
      requestSummary: { site: "fb-marketplace", op: "message", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/exchange/offerup/v1/items" && method === "GET") {
    const items = filterListings(l2.exchangeListings.values(), "offerup", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "offerup", items, total: items.length }),
      requestSummary: { site: "offerup", op: "items" },
      responseSummary: { count: items.length },
    };
  }
  if (path === "/exchange/offerup/v1/offers" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "listingId", "");
    if (!listingForSite(l2, "offerup", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "ou_offer"),
      listingId,
      site: "offerup",
      kind: "offer",
      fromName: strField(body, "name", "Buyer"),
      fromEmail: strField(body, "email", "buyer@ntwrk.local"),
      message: strField(body, "message", `Offer $${Math.round(numField(body, "offerCents", 0) / 100)}`),
      createdAtMs: nowMs,
      status: "sent",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const listing = l2.exchangeListings.get(listingId);
    const owner = listing ? resolveCitizen(ctx.state, { email: listing.contactEmail }) : undefined;
    if (owner) onCitizenOutboundTouch(ctx, { surface: "email", citizen: owner, text: action.message });
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.offer", {
      type: "exchange.offer",
      site: "offerup",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, offer: action }, 201),
      requestSummary: { site: "offerup", op: "offer", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 6. Peerspace ────────────────────────────────────────────────────────
  if (path === "/exchange/peerspace/v1/spaces" && method === "GET") {
    const spaces = filterListings(l2.exchangeListings.values(), "peerspace", url);
    return {
      service: "exchange",
      response: jsonResponse({ site: "peerspace", spaces, total: spaces.length }),
      requestSummary: { site: "peerspace", op: "spaces" },
      responseSummary: { count: spaces.length },
    };
  }
  if (path === "/exchange/peerspace/v1/bookings" && method === "POST") {
    const body = await parseJsonBody(req);
    const listingId = strField(body, "spaceId", "") || strField(body, "listingId", "");
    if (!listingForSite(l2, "peerspace", listingId)) {
      return { service: "exchange", response: jsonResponse({ ok: false, error: "listing_not_found", listingId }, 404) };
    }
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "ps_book"),
      listingId,
      site: "peerspace",
      kind: "booking",
      fromName: strField(body, "name", "Host"),
      fromEmail: strField(body, "email", "host@ntwrk.local"),
      message: strField(body, "message", "Space booking request"),
      createdAtMs: nowMs,
      status: "pending_host_approval",
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.booking", {
      type: "exchange.booking",
      site: "peerspace",
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, booking: action, status: action.status }, 201),
      requestSummary: { site: "peerspace", op: "booking", listingId: action.listingId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 7. Craigslist (Listings, Posting, Anonymous Relay Reply) ────────────
  const clPostMatch = /^\/exchange\/craigslist\/([^/]+)\/post\/?$/.exec(path);
  if (clPostMatch && method === "POST") {
    const city = normalizeCity(decodeURIComponent(clPostMatch[1]!)) || "nyc";
    const body = await parseJsonBody(req);
    const id = ctx.registry.nextId(ctx.state, `cl_${city}`);
    const clCode = strField(body, "clCode", "cpg");
    const category = (strField(body, "category", "gigs") as SeedExchangeListing["category"]);
    const created: SeedExchangeListing = {
      id,
      site: "craigslist",
      city,
      category,
      clCode,
      title: strField(body, "title", "Craigslist Listing"),
      summary: strField(body, "body", "") || strField(body, "summary", "Listing description"),
      neighborhood: strField(body, "neighborhood", "Manhattan"),
      priceCents: numField(body, "priceCents", 0),
      contactEmail: strField(body, "contactEmail", `${id}@reply.craigslist.local`),
      url: `${ctx.baseUrl}/web/exchange/craigslist/${city}/${clCode}/${id}`,
      postedAtMs: nowMs,
      tags: ["craigslist", clCode, "user-posted"],
    };
    l2.exchangeListings.set(id, created);
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, listing: created }, 201),
      requestSummary: { site: "craigslist", op: "post", city, clCode, id },
    };
  }

  const clReplyMatch = /^\/exchange\/craigslist\/reply\/([^/]+)\/?$/.exec(path);
  if (clReplyMatch && method === "POST") {
    const listingId = decodeURIComponent(clReplyMatch[1]!);
    const listing = l2.exchangeListings.get(listingId);
    if (!listing || listing.site !== "craigslist") {
      return {
        service: "exchange",
        response: jsonResponse({ error: "listing_not_found", listingId }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const { action, emailId } = recordCraigslistRelayEmail(ctx, listing, {
      fromName: strField(body, "name", "Network Applicant"),
      fromEmail: strField(body, "email", "applicant@ntwrk.local"),
      message: strField(body, "message", "Hello, replying to your Craigslist post."),
    });
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onExchangeInquiry({
        site: "craigslist",
        listingId,
        sellerIdentifier: listing.contactEmail || listingId,
        message: action.message,
        nowMs,
      });
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", "exchange.reply", {
      type: "exchange.reply",
      site: "craigslist",
      listingId,
      emailId,
      action,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, reply: action, relayEmailId: emailId, to: listing.contactEmail }, 201),
      requestSummary: { site: "craigslist", op: "reply", listingId, emailId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const genericGetMatch = /^\/exchange\/(leasebreak|listingsproject|furnishedfinder)\/v1\/listings\/?$/.exec(path);
  if (genericGetMatch && method === "GET") {
    const site = genericGetMatch[1] as SeedExchangeListing["site"];
    const listings = filterListings(l2.exchangeListings.values(), site, url);
    return {
      service: "exchange",
      response: jsonResponse({ site, listings, total: listings.length }),
      requestSummary: { site, op: "listings" },
      responseSummary: { count: listings.length },
    };
  }

  const genericPostMatch = /^\/exchange\/(streeteasy|zillow|spareroom|fb-marketplace|offerup|peerspace|leasebreak|listingsproject|furnishedfinder)\/v1\/listings\/?$/.exec(path);
  if (genericPostMatch && method === "POST") {
    const site = genericPostMatch[1] as SeedExchangeListing["site"];
    const body = await parseJsonBody(req);
    const city = normalizeCity(strField(body, "city", "nyc")) || "nyc";
    const id = ctx.registry.nextId(ctx.state, `${site.slice(0, 3)}_${city}`);
    const created: SeedExchangeListing = {
      id,
      site,
      city,
      category: (strField(body, "category", "items") as SeedExchangeListing["category"]),
      title: strField(body, "title", `${site} Listing`),
      summary: strField(body, "summary", "") || strField(body, "body", "Listing details"),
      neighborhood: strField(body, "neighborhood", "Downtown"),
      priceCents: numField(body, "priceCents", 0),
      contactEmail: strField(body, "contactEmail", `${id}@${site}.local`),
      url: `${ctx.baseUrl}/web/exchange/${site}/item/${id}`,
      postedAtMs: nowMs,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [site, city],
    };
    l2.exchangeListings.set(id, created);
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, listing: created }, 201),
      requestSummary: { site, op: "post_listing", city, id },
    };
  }

  const actionUpdateMatch = /^\/exchange\/([^/]+)\/v1\/(?:actions|bookings|inquiries)\/([^/]+)(?:\/(cancel|reply|accept|complete))?\/?$/.exec(path);
  if (actionUpdateMatch && (method === "PATCH" || method === "POST")) {
    const site = decodeURIComponent(actionUpdateMatch[1]!) as SeedExchangeListing["site"];
    const actionId = decodeURIComponent(actionUpdateMatch[2]!);
    const verb = actionUpdateMatch[3];
    const existing = l2.exchangeActions.find((a) => a.id === actionId && a.site === site);
    if (!existing) {
      return {
        service: "exchange",
        response: jsonResponse({ error: "action_not_found", actionId }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const requestedStatus = verb === "cancel"
      ? "cancelled"
      : verb === "accept"
        ? "accepted"
        : verb === "complete"
          ? "completed"
          : strField(body, "status", existing.status ?? "accepted");
    if (
      requestedStatus === "requested" ||
      requestedStatus === "sent" ||
      requestedStatus === "accepted" ||
      requestedStatus === "completed" ||
      requestedStatus === "cancelled" ||
      requestedStatus === "pending_host_approval"
    ) {
      existing.status = requestedStatus;
    }
    const replyText = strField(body, "replyText", "") || strField(body, "message", "");
    if (replyText) {
      existing.replyText = replyText;
    }
    existing.updatedAtMs = nowMs;
    const eventType = verb === "cancel" || existing.status === "cancelled"
      ? "exchange.booking.cancelled"
      : replyText
        ? "exchange.reply"
        : `exchange.action.${existing.status ?? "updated"}`;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "exchange", eventType, {
      type: eventType,
      site,
      action: existing,
    });
    return {
      service: "exchange",
      response: jsonResponse({ ok: true, action: existing, status: existing.status }, 200),
      requestSummary: { site, op: verb ?? "update_action", actionId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const clListMatch = /^\/exchange\/craigslist\/([^/]+)(?:\/([^/]+))?\/?$/.exec(path);
  if (clListMatch && method === "GET") {
    const city = normalizeCity(decodeURIComponent(clListMatch[1]!));
    const sub = clListMatch[2] ? decodeURIComponent(clListMatch[2]).toLowerCase() : "";
    const listings = [...l2.exchangeListings.values()]
      .filter((l) => l.site === "craigslist")
      .filter((l) => (!city || l.city === city))
      .filter((l) => (!sub || sub === "listings" || l.clCode === sub || l.category === sub));
    return {
      service: "exchange",
      response: jsonResponse({ site: "craigslist", city: city || "all", listings, total: listings.length }),
      requestSummary: { site: "craigslist", op: "list", city, sub },
      responseSummary: { count: listings.length },
    };
  }

  return null;
}
