import { parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import {
  getLayer2State,
  type SeedCity,
  type SeedExchangeAction,
  type SeedExchangeListing,
} from "../seeds/index.ts";
import { recordCraigslistRelayEmail } from "../services/exchange.ts";
import {
  checkWebCaptcha,
  escapeHtml,
  formatMoney,
  htmlResponse,
  readWebSession,
  renderPage,
} from "./layout.ts";

type ExchangeWebSite = SeedExchangeListing["site"];

const EXCHANGE_SITES = new Set<string>([
  "streeteasy",
  "zillow",
  "hotpads",
  "spareroom",
  "fb-marketplace",
  "offerup",
  "peerspace",
  "leasebreak",
  "listingsproject",
  "furnishedfinder",
  "craigslist",
]);

function parseExchangeRoute(path: string): { site: ExchangeWebSite; displaySite: string; sub: string; basePath: string } | null {
  const m1 = /^\/web\/exchange\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (m1 && EXCHANGE_SITES.has(m1[1]!)) {
    const rawSite = m1[1]!;
    return {
      site: (rawSite === "hotpads" ? "zillow" : rawSite) as ExchangeWebSite,
      displaySite: rawSite,
      sub: (m1[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/exchange/${rawSite}`,
    };
  }
  const m2 = /^\/web\/([^/]+)(?:\/(.*))?$/.exec(path);
  if (m2 && EXCHANGE_SITES.has(m2[1]!)) {
    const rawSite = m2[1]!;
    return {
      site: (rawSite === "hotpads" ? "zillow" : rawSite) as ExchangeWebSite,
      displaySite: rawSite,
      sub: (m2[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/${rawSite}`,
    };
  }
  return null;
}

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  if (s === "nyc" || s === "newyork" || s.includes("new york")) return "nyc";
  if (s === "sf" || s === "sfbay" || s.includes("san francisco")) return "sf";
  if (s === "la" || s === "losangeles" || s.includes("los angeles")) return "la";
  if (s === "chicago" || s === "chi") return "chicago";
  if (s === "miami" || s === "mia") return "miami";
  return "";
}

function brandFor(site: ExchangeWebSite): string {
  switch (site) {
    case "streeteasy":
      return "StreetEasy Twin";
    case "zillow":
      return "Zillow Twin";
    case "spareroom":
      return "SpareRoom Twin";
    case "fb-marketplace":
      return "Facebook Marketplace Twin";
    case "offerup":
      return "OfferUp Twin";
    case "peerspace":
      return "Peerspace Twin";
    case "leasebreak":
      return "Leasebreak Twin";
    case "listingsproject":
      return "Listings Project Twin";
    case "furnishedfinder":
      return "Furnished Finder Twin";
    case "craigslist":
      return "Craigslist Twin";
    default:
      return `${site} Twin`;
  }
}

export async function handleExchangeWeb(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const parsed = parseExchangeRoute(url.pathname);
  if (!parsed) return null;

  const captcha = checkWebCaptcha(ctx, "exchange", url.pathname);
  if (captcha) return captcha;

  const { site, displaySite, sub, basePath } = parsed;
  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const brand = displaySite === "hotpads" ? "HotPads Twin" : brandFor(site);
  const session = readWebSession(ctx, req, site);

  const navLinks = [
    { href: `${basePath}?city=nyc`, label: "NYC" },
    { href: `${basePath}?city=sf`, label: "SF" },
    { href: `${basePath}?city=la`, label: "LA" },
    ...(site === "craigslist" ? [{ href: `${basePath}/nyc/post`, label: "Post Listing / Gig" }] : []),
  ];

  // ── Craigslist Post Form (/craigslist/:city/post) ───────────────────────
  const clPostMatch = /^([^/]+)\/post$/.exec(sub);
  if (site === "craigslist" && clPostMatch) {
    const city = normalizeCity(clPostMatch[1]!) || "nyc";
    let banner: string | undefined;
    let createdListing: SeedExchangeListing | undefined;

    if (method === "POST") {
      const form = await parseFormBody(req);
      const id = ctx.registry.nextId(ctx.state, `cl_${city}`);
      const clCode = (form.clCode || "cpg").trim();
      const category = (form.category || "gigs") as SeedExchangeListing["category"];
      const priceDollars = Number(form.price || "0") || 0;
      createdListing = {
        id,
        site: "craigslist",
        city,
        category,
        clCode,
        title: (form.title || "NYC 1099 Event Host / Casting Gig").trim(),
        summary: (form.summary || "Community casting / event support.").trim(),
        neighborhood: (form.neighborhood || "Manhattan").trim(),
        priceCents: Math.max(0, Math.round(priceDollars * 100)),
        contactEmail: (form.contactEmail || `${id}@reply.craigslist.local`).trim(),
        url: `${ctx.baseUrl}${basePath}/item/${id}`,
        postedAtMs: nowMs,
        tags: ["craigslist", clCode, "1099", "user-posted"],
      };
      l2.exchangeListings.set(id, createdListing);
      banner = `Published Craigslist listing ${id}: ${createdListing.title}`;
    }

    return {
      service: "exchange",
      response: htmlResponse(
        renderPage({
          title: `Post to Craigslist (${city.toUpperCase()})`,
          brand,
          navLinks,
          session,
          statusBanner: banner,
          body: `<h1>Post to Craigslist (${escapeHtml(city.toUpperCase())})</h1>
            ${createdListing ? `<p><a href="${escapeHtml(basePath)}/item/${escapeHtml(createdListing.id)}">View published listing</a></p>` : ""}
            <form method="POST" action="${escapeHtml(basePath)}/${escapeHtml(city)}/post" aria-label="Create Craigslist post">
              <label>Section code <select name="clCode">
                <option value="cpg">cpg — Computer / Casting / 1099 Gigs</option>
                <option value="tlg">tlg — Talent / Event Hosting Gigs</option>
                <option value="roo">roo — Rooms & Shares</option>
                <option value="apa">apa — Apartments / Housing</option>
                <option value="fua">fua — Furniture / For Sale</option>
              </select></label>
              <label>Category <select name="category">
                <option value="gigs">Gigs (1099)</option>
                <option value="housing_roommate_search">Rooms / Roommates</option>
                <option value="housing_apt">Apartments</option>
                <option value="items">For Sale</option>
              </select></label>
              <label>Title <input name="title" placeholder="NYC 1099 Social Event Host — Paid Gig" required /></label>
              <label>Neighborhood <input name="neighborhood" value="SoHo" required /></label>
              <label>Compensation / Price (USD) <input name="price" type="number" value="150" /></label>
              <label>Reply email <input name="contactEmail" type="email" value="casting@ntwrk.local" required /></label>
              <label>Description <textarea name="summary" rows="4" required></textarea></label>
              <button type="submit">Publish Post</button>
            </form>`,
        }),
      ),
    };
  }

  // ── Listing Detail + Inquiry / Reply Form (/item/:id or /:city/:clCode/:id)
  const itemMatch = /^(?:item\/([^/]+)|(?:nyc|sf|la|chicago|miami)\/[^/]+\/([^/]+))$/.exec(sub);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1] || itemMatch[2]!);
    const listing = l2.exchangeListings.get(id);
    if (!listing || listing.site !== site) {
      return {
        service: "exchange",
        response: htmlResponse(renderPage({ title: "Listing not found", brand, navLinks, session, body: "<h1>Listing not found</h1>" }), 404),
      };
    }

    let banner: string | undefined;
    if (method === "POST") {
      const form = await parseFormBody(req);
      const fromName = (form.name || session?.handle || "Network Member").trim();
      const fromEmail = (form.email || session?.email || "member@ntwrk.local").trim();
      const message = (form.message || "Hello, interested in this listing.").trim();

      if (site === "craigslist") {
        const { emailId } = recordCraigslistRelayEmail(ctx, listing, { fromName, fromEmail, message });
        banner = `Reply relayed via Craigslist email (${emailId}) to ${listing.contactEmail}.`;
      } else {
        const kind: SeedExchangeAction["kind"] =
          site === "peerspace"
            ? "booking"
            : site === "offerup"
              ? "offer"
              : site === "fb-marketplace"
                ? "message"
                : "inquiry";
        const action: SeedExchangeAction = {
          id: ctx.registry.nextId(ctx.state, "ex_act"),
          listingId: listing.id,
          site,
          kind,
          fromName,
          fromEmail,
          message,
          createdAtMs: nowMs,
        };
        l2.exchangeActions.push(action);
        if (
          ctx.state.livingWorld.isEnabled() &&
          (site === "streeteasy" ||
            site === "zillow" ||
            site === "spareroom" ||
            site === "fb-marketplace" ||
            site === "offerup" ||
            site === "peerspace")
        ) {
          ctx.state.livingWorld.onExchangeInquiry({
            site,
            listingId: listing.id,
            sellerIdentifier: listing.contactEmail || listing.id,
            message,
            nowMs,
          });
        }
        await ctx.webhooks.dispatch(ctx.state, "exchange", `exchange.${kind}`, {
          type: `exchange.${kind}`,
          site,
          listingId: listing.id,
          action,
        });
        banner = `Submitted ${kind} (${action.id}) for ${listing.title}.`;
      }
    }

    const ctaLabel =
      site === "peerspace"
        ? "Request Booking"
        : site === "offerup"
          ? "Make Offer"
          : site === "craigslist"
            ? "Send Relay Reply"
            : "Send Inquiry";

    return {
      service: "exchange",
      response: htmlResponse(
        renderPage({
          title: listing.title,
          brand,
          navLinks,
          session,
          statusBanner: banner,
          body: `<article data-listing-id="${escapeHtml(listing.id)}" data-site="${escapeHtml(site)}"${
            listing.noFee ? ' data-no-fee="true"' : ""
          }>
            <h1>${escapeHtml(listing.title)}</h1>
            <p class="meta">${escapeHtml(listing.neighborhood)}, ${escapeHtml(listing.city.toUpperCase())} · ${escapeHtml(formatMoney(listing.priceCents))}${
              listing.noFee ? " · No Fee" : ""
            }${listing.beds ? ` · ${listing.beds} bed` : ""}${listing.capacity ? ` · Cap ${listing.capacity}` : ""}</p>
            <p>${escapeHtml(listing.summary)}</p>
            <p class="meta">Contact: ${escapeHtml(listing.contactEmail)}</p>
            <form method="POST" action="${escapeHtml(basePath)}/item/${escapeHtml(listing.id)}" aria-label="${escapeHtml(ctaLabel)}">
              <label>Your name <input name="name" value="${escapeHtml(session?.handle ?? "")}" required /></label>
              <label>Your email <input name="email" type="email" value="${escapeHtml(session?.email ?? "member@ntwrk.local")}" required /></label>
              <label>Message <textarea name="message" rows="3" required></textarea></label>
              <button type="submit">${escapeHtml(ctaLabel)}</button>
            </form>
          </article>`,
        }),
      ),
    };
  }

  // ── Search & Listings Directory ─────────────────────────────────────────
  const subParts = sub.split("/").filter(Boolean);
  const pathCity = normalizeCity(subParts[0] ?? "");
  const clSearchMatch = /(?:^|\/)search\/([a-z]{3})(?:\/|$)/i.exec(sub);
  const clCode = (clSearchMatch?.[1] ?? url.searchParams.get("clCode") ?? "").trim().toLowerCase();
  const city = normalizeCity(url.searchParams.get("city") ?? pathCity);
  const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
  const noFee = url.searchParams.get("noFee") === "true" || url.searchParams.get("no_fee") === "true";
  const maxPriceDollars = Number(url.searchParams.get("maxPrice") ?? url.searchParams.get("max_price") ?? "0") || 0;

  const listings = [...l2.exchangeListings.values()]
    .filter((l) => l.site === site)
    .filter((l) => (!city || l.city === city))
    .filter((l) => (!clCode || (l.clCode ?? "").toLowerCase() === clCode))
    .filter((l) => (!noFee || Boolean(l.noFee)))
    .filter((l) => (maxPriceDollars <= 0 || l.priceCents <= maxPriceDollars * 100))
    .filter((l) => !q || `${l.title} ${l.summary} ${l.neighborhood} ${l.tags.join(" ")}`.toLowerCase().includes(q));

  const cards = listings
    .map(
      (l) => `<article data-listing-id="${escapeHtml(l.id)}" data-category="${escapeHtml(l.category)}"${l.noFee ? ' data-no-fee="true"' : ""}>
        <h2><a href="${escapeHtml(basePath)}/item/${escapeHtml(l.id)}">${escapeHtml(l.title)}</a></h2>
        <p class="meta">${escapeHtml(l.neighborhood)}, ${escapeHtml(l.city.toUpperCase())} · ${escapeHtml(formatMoney(l.priceCents))}${
          l.noFee ? " · No Fee" : ""
        }${l.clCode ? ` · [${escapeHtml(l.clCode)}]` : ""}</p>
        <p>${escapeHtml(l.summary)}</p>
      </article>`,
    )
    .join("\n");

  return {
    service: "exchange",
    response: htmlResponse(
      renderPage({
        title: `${brand} Listings`,
        brand,
        navLinks,
        session,
        body: `<h1>${escapeHtml(brand)}${city ? ` — ${escapeHtml(city.toUpperCase())}` : ""}</h1>
          <form method="GET" action="${escapeHtml(basePath)}" aria-label="Filter listings">
            <label>Keywords <input name="q" value="${escapeHtml(q)}" placeholder="studio, roommate, desk..." /></label>
            <label>City <select name="city">
              <option value="">All cities</option>
              <option value="nyc"${city === "nyc" ? " selected" : ""}>NYC</option>
              <option value="sf"${city === "sf" ? " selected" : ""}>SF</option>
              <option value="la"${city === "la" ? " selected" : ""}>LA</option>
              <option value="chicago"${city === "chicago" ? " selected" : ""}>Chicago</option>
              <option value="miami"${city === "miami" ? " selected" : ""}>Miami</option>
            </select></label>
            <label>Max price (USD) <input name="maxPrice" type="number" value="${maxPriceDollars || ""}" /></label>
            <label><input type="checkbox" name="noFee" value="true"${noFee ? " checked" : ""} /> No fee only</label>
            <button type="submit">Filter Listings</button>
          </form>
          <section aria-label="Listings">${cards || "<p>No matching listings found.</p>"}</section>`,
      }),
    ),
  };
}
