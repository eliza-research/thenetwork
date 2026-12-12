import { parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State, type Layer2TwinState, type SeedEvent } from "../seeds/index.ts";
import { registerLumaGuest } from "../services/events.ts";
import {
  checkWebCaptcha,
  escapeHtml,
  formatMoney,
  htmlResponse,
  readWebSession,
  renderPage,
} from "./layout.ts";

type EventSite = SeedEvent["site"];
type DirectoryEvent = Omit<SeedEvent, "city" | "guests"> & { city: string };
type PartifulListing = DirectoryEvent & { site: "partiful"; guests: SeedEvent["guests"] };

const partifulListings = new WeakMap<Layer2TwinState, Map<string, PartifulListing>>();

export function findPartifulEvent(state: Layer2TwinState, id: string) {
  const stored = state.events.get(id);
  if (stored?.site === "partiful") return stored;
  const url = `https://partiful.com/e/${id}`;
  return [...state.events.values()].find(event => event.site === "partiful" && event.url === url)
    ?? partifulListings.get(state)?.get(id);
}

function parseEventRoute(path: string): { site: EventSite; sub: string; basePath: string } | null {
  const m1 = /^\/web\/events\/(luma|meetup|partiful|eventbrite|parks)(?:\/(.*))?$/.exec(path);
  if (m1) {
    return {
      site: m1[1] as EventSite,
      sub: (m1[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/events/${m1[1]}`,
    };
  }
  const m2 = /^\/web\/(luma|meetup|partiful|eventbrite|parks)(?:\/(.*))?$/.exec(path);
  if (m2) {
    return {
      site: m2[1] as EventSite,
      sub: (m2[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/${m2[1]}`,
    };
  }
  return null;
}

const LAUNCH_CITIES: Record<string, { label: string; short: string; neighborhood: string; address: string }> = {
  nyc: { label: "New York", short: "NYC", neighborhood: "West Village", address: "112 MacDougal St, New York, NY" },
  sf: { label: "San Francisco", short: "SF", neighborhood: "Mission", address: "600 Guerrero St, San Francisco, CA" },
  la: { label: "Los Angeles", short: "LA", neighborhood: "Silver Lake", address: "3510 Sunset Blvd, Los Angeles, CA" },
  chicago: { label: "Chicago", short: "Chicago", neighborhood: "Logan Square", address: "2522 N Milwaukee Ave, Chicago, IL" },
  austin: { label: "Austin", short: "Austin", neighborhood: "East Austin", address: "1704 E 6th St, Austin, TX" },
  london: { label: "London", short: "London", neighborhood: "Shoreditch", address: "42 Redchurch St, London E2 7DP" },
  miami: { label: "Miami", short: "Miami", neighborhood: "Wynwood", address: "261 NW 26th St, Miami, FL" },
  seattle: { label: "Seattle", short: "Seattle", neighborhood: "Capitol Hill", address: "1420 10th Ave, Seattle, WA" },
  boston: { label: "Boston", short: "Boston", neighborhood: "Back Bay", address: "245 Newbury St, Boston, MA" },
};

function normalizeCitySlug(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return "";
  if (s.includes("new-york") || s.includes("ny--new-york") || s === "nyc") return "nyc";
  if (s.includes("san-francisco") || s.includes("ca--san-francisco") || s === "sf") return "sf";
  if (s.includes("los-angeles") || s.includes("ca--los-angeles") || s === "la") return "la";
  if (s.includes("chicago") || s.includes("il--chicago") || s === "chi") return "chicago";
  if (s.includes("austin") || s.includes("tx--austin") || s === "atx") return "austin";
  if (s.includes("london") || s.includes("united-kingdom--london")) return "london";
  if (s.includes("miami") || s.includes("fl--miami") || s === "mia") return "miami";
  if (s.includes("seattle") || s.includes("wa--seattle") || s === "sea") return "seattle";
  if (s.includes("boston") || s.includes("ma--boston") || s === "bos") return "boston";
  return s;
}

function cityLocality(city: string): string {
  return LAUNCH_CITIES[city]?.label ?? "New York";
}

function makeCitySupplementalEvents(
  site: EventSite,
  city: string,
  nowMs: number,
  baseUrl: string,
  singles: boolean,
): DirectoryEvent[] {
  const info = LAUNCH_CITIES[city];
  if (!info) return [];
  const startMs = nowMs + 2 * 86_400_000;
  const endMs = startMs + 7_200_000;
  const id = `ev_${site}_${city}_${singles ? "singles" : "social"}_1`;
  const canonicalUrl =
    site === "luma"
      ? `https://lu.ma/${city}-coffee-salon`
      : site === "eventbrite"
        ? `https://www.eventbrite.com/e/${city}-${singles ? "singles" : "community"}-salon-1001`
        : site === "meetup"
          ? `https://www.meetup.com/${city}-friends/events/${id}/`
          : site === "partiful"
            ? `https://partiful.com/e/${id}`
            : `${baseUrl}/web/${site}/events/${id}`;
  return [
    {
      id,
      site,
      city,
      title: singles
        ? `${info.short} Morning Coffee & Books Singles Social`
        : `${info.short} Neighborhood Coffee & Bookstore Salon`,
      description: singles
        ? `Daytime cafe conversation mixer for adults in ${info.label}.`
        : `Small-group neighborhood coffee and conversation meetup in ${info.label}.`,
      venueName: `${info.short} Commons Roasters`,
      venueAddress: info.address,
      neighborhood: info.neighborhood,
      startsAtMs: startMs,
      endsAtMs: endMs,
      priceCents: 0,
      audienceCeiling: site === "parks" ? "all_ages" : "adult_18",
      vettedAllAges: site === "parks",
      url: canonicalUrl,
      tags: singles ? ["singles", "coffee", "books"] : ["coffee", "books", "community"],
    },
  ];
}

export function eventToJsonLd(ev: {
  id: string;
  title: string;
  description: string;
  startsAtMs: number;
  endsAtMs: number;
  url: string;
  priceCents: number;
  venueName: string;
  venueAddress: string;
  city: string;
}): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "Event",
    identifier: ev.id,
    name: ev.title,
    description: ev.description,
    startDate: new Date(ev.startsAtMs).toISOString(),
    endDate: new Date(ev.endsAtMs).toISOString(),
    url: ev.url,
    isAccessibleForFree: ev.priceCents === 0,
    location: {
      "@type": "Place",
      name: ev.venueName,
      address: {
        "@type": "PostalAddress",
        streetAddress: ev.venueAddress,
        addressLocality: cityLocality(ev.city),
      },
    },
  };
}

function brandFor(site: EventSite): string {
  if (site === "luma") return "Luma Twin";
  if (site === "meetup") return "Meetup Twin";
  if (site === "partiful") return "Partiful Twin";
  if (site === "eventbrite") return "Eventbrite Twin";
  return "Municipal Parks Twin";
}

export async function handleEventsWeb(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const parsed = parseEventRoute(url.pathname);
  if (!parsed) return null;

  const { site, sub, basePath } = parsed;
  const serviceName = site === "luma" ? "luma" : "discovery";
  const captcha = checkWebCaptcha(ctx, serviceName, url.pathname);
  if (captcha) return captcha;

  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const brand = brandFor(site);
  const session = readWebSession(ctx, req, site);

  const navLinks = [
    { href: `${basePath}/nyc`, label: "NYC" },
    { href: `${basePath}/sf`, label: "SF" },
    { href: `${basePath}/la`, label: "LA" },
    { href: `${basePath}/chicago`, label: "Chicago" },
    { href: `${basePath}/miami`, label: "Miami" },
  ];

  const detailMatch = /^(?:e|events)\/([^/]+)$/.exec(sub);
  if (detailMatch) {
    const id = decodeURIComponent(detailMatch[1]!);
    const ev = site === "partiful" ? findPartifulEvent(l2, id) : l2.events.get(id);
    if (!ev || ev.site !== site) {
      return {
        service: serviceName,
        response: htmlResponse(renderPage({ title: "Event not found", brand, navLinks, session, body: "<h1>Event not found</h1>" }), 404),
      };
    }

    let banner: string | undefined;
    let webhookTriggered: string[] | undefined;

    if (method === "POST") {
      const form = await parseFormBody(req);
      const fullName = (form.name || form.fullName || "Guest Member").trim();
      const firstName = fullName.split(/\s+/)[0] || "Guest";
      const email = (form.email || "guest@ntwrk.local").trim();
      const phone = (form.phone || "").trim() || undefined;

      if (ev.site === "luma") {
        const answers = [
          ...(form.adult_18_plus ? [{ id: "adult_18_plus", label: "Confirm 18+", answer: form.adult_18_plus }] : []),
          ...(form.interest_detail ? [{ id: "interest_detail", label: "What brings you here?", answer: form.interest_detail }] : []),
        ];
        const res = await registerLumaGuest(ctx, ev, {
          firstName,
          fullName,
          email,
          phone,
          registrationAnswers: answers,
        });
        webhookTriggered = res.webhookTriggered;
        banner = `RSVP submitted for ${ev.title} (${res.guest.id}).`;
      } else {
        ev.guests.push({
          id: ctx.registry.nextId(ctx.state, `${site}_rsvp`),
          eventId: ev.id,
          firstName,
          fullName,
          email,
          phone,
          status: "approved",
          registrationAnswers: [],
          registeredAtMs: nowMs,
        });
        banner = `RSVP confirmed for ${ev.title}.`;
      }
    }

    const rsvpForm =
      site === "luma"
        ? `<form method="POST" action="${escapeHtml(basePath)}/e/${escapeHtml(ev.id)}" aria-label="RSVP to ${escapeHtml(ev.title)}">
            <label>Full name <input name="name" required /></label>
            <label>Email <input name="email" type="email" required /></label>
            <label>Phone (optional) <input name="phone" type="tel" /></label>
            <label><input type="checkbox" name="adult_18_plus" value="yes" /> I confirm I am 18 or older</label>
            <label>What brings you to this event? <textarea name="interest_detail" rows="2"></textarea></label>
            <button type="submit">Request to Join</button>
          </form>`
        : `<form method="POST" action="${escapeHtml(basePath)}/events/${escapeHtml(ev.id)}" aria-label="RSVP to ${escapeHtml(ev.title)}">
            <label>Full name <input name="name" required /></label>
            <label>Email <input name="email" type="email" required /></label>
            <button type="submit">RSVP Going</button>
          </form>`;

    return {
      service: serviceName,
      webhookTriggered,
      response: htmlResponse(
        renderPage({
          title: ev.title,
          brand,
          navLinks,
          session,
          statusBanner: banner,
          jsonLd: [eventToJsonLd(ev)],
          body: `<article data-event-id="${escapeHtml(ev.id)}" data-audience="${escapeHtml(ev.audienceCeiling)}" data-vetted-all-ages="${ev.vettedAllAges ? "true" : "false"}">
            <h1>${escapeHtml(ev.title)}</h1>
            <p class="meta">${escapeHtml(ev.venueName)} · ${escapeHtml(ev.venueAddress)} · ${escapeHtml(formatMoney(ev.priceCents))} · Audience: ${escapeHtml(ev.audienceCeiling)}</p>
            <p>${escapeHtml(ev.description)}</p>
            <p class="meta">Guests registered: ${ev.guests.length}</p>
            ${rsvpForm}
          </article>`,
        }),
      ),
    };
  }

  let cityFilter = normalizeCitySlug(url.searchParams.get("city") ?? "");
  let isSinglesListing = false;
  const ebCityMatch = /^d\/([^/]+)(?:\/(events|singles))?$/.exec(sub);
  if (ebCityMatch) {
    cityFilter = normalizeCitySlug(ebCityMatch[1]!);
    isSinglesListing = ebCityMatch[2] === "singles";
  } else if (sub && !sub.includes("/")) {
    cityFilter = normalizeCitySlug(sub);
  }

  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const seeded = [...l2.events.values()]
    .filter((e) => e.site === site)
    .filter((e) => (!cityFilter || e.city === cityFilter))
    .filter((e) => !q || `${e.title} ${e.description} ${e.neighborhood} ${e.tags.join(" ")}`.toLowerCase().includes(q));

  const supplementalCities = cityFilter
    ? seeded.length === 0 || isSinglesListing
      ? [cityFilter]
      : []
    : Object.keys(LAUNCH_CITIES).filter((c) => c !== "nyc" && c !== "sf" && c !== "la");
  const supplemental = supplementalCities
    .flatMap((c) => makeCitySupplementalEvents(site, c, nowMs, ctx.baseUrl, isSinglesListing))
    .filter((e) => !q || `${e.title} ${e.description} ${e.neighborhood} ${e.tags.join(" ")}`.toLowerCase().includes(q));
  if (site === "partiful" && supplemental.length > 0) {
    const listings = partifulListings.get(l2) ?? new Map<string, PartifulListing>();
    for (const event of supplemental) {
      listings.set(event.id, { ...event, site, guests: listings.get(event.id)?.guests ?? [] });
    }
    partifulListings.set(l2, listings);
  }
  const events = [...seeded, ...supplemental];

  const cards = events
    .map((e) => {
      const detailHref = site === "luma" ? `${basePath}/e/${escapeHtml(e.id)}` : `${basePath}/events/${escapeHtml(e.id)}`;
      return `<article data-event-id="${escapeHtml(e.id)}" data-audience="${escapeHtml(e.audienceCeiling)}" data-vetted-all-ages="${e.vettedAllAges ? "true" : "false"}">
        <h2><a href="${detailHref}">${escapeHtml(e.title)}</a></h2>
        <p class="meta">${escapeHtml(e.venueName)} (${escapeHtml(e.neighborhood)}, ${escapeHtml(e.city.toUpperCase())}) · ${escapeHtml(formatMoney(e.priceCents))} · ${escapeHtml(e.audienceCeiling)}</p>
        <p>${escapeHtml(e.description)}</p>
      </article>`;
    })
    .join("\n");

  return {
    service: serviceName,
    response: htmlResponse(
      renderPage({
        title: `${brand} Directory`,
        brand,
        navLinks,
        session,
        jsonLd: events.map(eventToJsonLd),
        body: `<h1>${escapeHtml(brand)}${cityFilter ? ` — ${escapeHtml(cityFilter.toUpperCase())}` : ""}</h1>
          <form method="GET" action="${escapeHtml(basePath)}" aria-label="Search events">
            <label>Search <input name="q" value="${escapeHtml(q)}" placeholder="run club, park, mixer..." /></label>
            <label>City <select name="city">
              <option value="">All cities</option>
              <option value="nyc"${cityFilter === "nyc" ? " selected" : ""}>NYC</option>
              <option value="sf"${cityFilter === "sf" ? " selected" : ""}>SF</option>
              <option value="la"${cityFilter === "la" ? " selected" : ""}>LA</option>
              <option value="chicago"${cityFilter === "chicago" ? " selected" : ""}>Chicago</option>
              <option value="miami"${cityFilter === "miami" ? " selected" : ""}>Miami</option>
            </select></label>
            <button type="submit">Search Events</button>
          </form>
          <section aria-label="Events list">${cards || "<p>No events found.</p>"}</section>`,
      }),
    ),
  };
}
