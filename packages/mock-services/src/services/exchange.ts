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

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  if (s === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
  if (s === "sf" || s.includes("san francisco") || s.includes("sfbay")) return "sf";
  if (s === "la" || s.includes("los angeles")) return "la";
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
  const maxPrice = Number(url.searchParams.get("maxPrice") ?? url.searchParams.get("max_price") ?? "0") || 0;
  const minBeds = Number(url.searchParams.get("beds") ?? "0") || 0;
  const category = (url.searchParams.get("category") ?? "").trim().toLowerCase();
  const clCode = (url.searchParams.get("clCode") ?? "").trim().toLowerCase();

  const out: SeedExchangeListing[] = [];
  for (const item of listings) {
    if (item.site !== site) continue;
    if (city && item.city !== city) continue;
    if (noFee && !item.noFee) continue;
    if (maxPrice > 0 && item.priceCents > maxPrice) continue;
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

  // ── 1. StreetEasy ───────────────────────────────────────────────────────
  if (path === "/exchange/streeteasy/v1/listings" && method === "GET") {
    const listings = filterListings(l2.exchangeListings.values(), "streeteasy", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "streeteasy", listings, total: listings.length }),
      requestSummary: { site: "streeteasy", op: "listings" },
      responseSummary: { count: listings.length },
    };
  }
  if (path === "/exchange/streeteasy/v1/inquiries" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "se_inq"),
      listingId: strField(body, "listingId", ""),
      site: "streeteasy",
      kind: "inquiry",
      fromName: strField(body, "name", "Renter"),
      fromEmail: strField(body, "email", "renter@ntwrk.local"),
      message: strField(body, "message", "Interested in scheduling a tour."),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, inquiry: action }, 201),
      requestSummary: { site: "streeteasy", op: "inquiry", listingId: action.listingId },
    };
  }

  // ── 2. Zillow ───────────────────────────────────────────────────────────
  if (path === "/exchange/zillow/v1/search" && method === "GET") {
    const listings = filterListings(l2.exchangeListings.values(), "zillow", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "zillow", results: listings, total: listings.length }),
      requestSummary: { site: "zillow", op: "search" },
      responseSummary: { count: listings.length },
    };
  }
  if (path === "/exchange/zillow/v1/contact" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "zil_msg"),
      listingId: strField(body, "listingId", ""),
      site: "zillow",
      kind: "inquiry",
      fromName: strField(body, "name", "Renter"),
      fromEmail: strField(body, "email", "renter@ntwrk.local"),
      message: strField(body, "message", "Requesting tour availability."),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, contact: action }, 201),
      requestSummary: { site: "zillow", op: "contact", listingId: action.listingId },
    };
  }

  // ── 3. SpareRoom ────────────────────────────────────────────────────────
  if (path === "/exchange/spareroom/v1/rooms" && method === "GET") {
    const rooms = filterListings(l2.exchangeListings.values(), "spareroom", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "spareroom", rooms, total: rooms.length }),
      requestSummary: { site: "spareroom", op: "rooms" },
      responseSummary: { count: rooms.length },
    };
  }
  if (path === "/exchange/spareroom/v1/inquiries" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "sr_inq"),
      listingId: strField(body, "listingId", ""),
      site: "spareroom",
      kind: "inquiry",
      fromName: strField(body, "name", "Roommate Seeker"),
      fromEmail: strField(body, "email", "seeker@ntwrk.local"),
      message: strField(body, "message", "Hi, would love to view the room."),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, inquiry: action }, 201),
      requestSummary: { site: "spareroom", op: "inquiry", listingId: action.listingId },
    };
  }

  // ── 4. Facebook Marketplace ─────────────────────────────────────────────
  if (path === "/exchange/fb-marketplace/v1/items" && method === "GET") {
    const items = filterListings(l2.exchangeListings.values(), "fb-marketplace", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "fb-marketplace", items, total: items.length }),
      requestSummary: { site: "fb-marketplace", op: "items" },
      responseSummary: { count: items.length },
    };
  }
  if (path === "/exchange/fb-marketplace/v1/messages" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "fbm_msg"),
      listingId: strField(body, "listingId", ""),
      site: "fb-marketplace",
      kind: "message",
      fromName: strField(body, "name", "Buyer"),
      fromEmail: strField(body, "email", "buyer@ntwrk.local"),
      message: strField(body, "message", "Is this still available?"),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, message: action }, 201),
      requestSummary: { site: "fb-marketplace", op: "message", listingId: action.listingId },
    };
  }

  // ── 5. OfferUp ──────────────────────────────────────────────────────────
  if (path === "/exchange/offerup/v1/items" && method === "GET") {
    const items = filterListings(l2.exchangeListings.values(), "offerup", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "offerup", items, total: items.length }),
      requestSummary: { site: "offerup", op: "items" },
      responseSummary: { count: items.length },
    };
  }
  if (path === "/exchange/offerup/v1/offers" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "ou_offer"),
      listingId: strField(body, "listingId", ""),
      site: "offerup",
      kind: "offer",
      fromName: strField(body, "name", "Buyer"),
      fromEmail: strField(body, "email", "buyer@ntwrk.local"),
      message: strField(body, "message", `Offer $${Math.round(numField(body, "offerCents", 0) / 100)}`),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, offer: action }, 201),
      requestSummary: { site: "offerup", op: "offer", listingId: action.listingId },
    };
  }

  // ── 6. Peerspace ────────────────────────────────────────────────────────
  if (path === "/exchange/peerspace/v1/spaces" && method === "GET") {
    const spaces = filterListings(l2.exchangeListings.values(), "peerspace", url);
    return {
      service: "discovery",
      response: jsonResponse({ site: "peerspace", spaces, total: spaces.length }),
      requestSummary: { site: "peerspace", op: "spaces" },
      responseSummary: { count: spaces.length },
    };
  }
  if (path === "/exchange/peerspace/v1/bookings" && method === "POST") {
    const body = await parseJsonBody(req);
    const action: SeedExchangeAction = {
      id: ctx.registry.nextId(ctx.state, "ps_book"),
      listingId: strField(body, "spaceId", "") || strField(body, "listingId", ""),
      site: "peerspace",
      kind: "booking",
      fromName: strField(body, "name", "Host"),
      fromEmail: strField(body, "email", "host@ntwrk.local"),
      message: strField(body, "message", "Space booking request"),
      createdAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, booking: action, status: "pending_host_approval" }, 201),
      requestSummary: { site: "peerspace", op: "booking", listingId: action.listingId },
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
      service: "discovery",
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
        service: "discovery",
        response: jsonResponse({ error: "listing_not_found", listingId }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const { action, emailId } = recordCraigslistRelayEmail(ctx, listing, {
      fromName: strField(body, "name", "Network Applicant"),
      fromEmail: strField(body, "email", "applicant@ntwrk.local"),
      message: strField(body, "message", "Hello, replying to your Craigslist post."),
    });
    return {
      service: "discovery",
      response: jsonResponse({ ok: true, reply: action, relayEmailId: emailId, to: listing.contactEmail }, 201),
      requestSummary: { site: "craigslist", op: "reply", listingId, emailId },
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
      service: "discovery",
      response: jsonResponse({ site: "craigslist", city: city || "all", listings, total: listings.length }),
      requestSummary: { site: "craigslist", op: "list", city, sub },
      responseSummary: { count: listings.length },
    };
  }

  return null;
}
