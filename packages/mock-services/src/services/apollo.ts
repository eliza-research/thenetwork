import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import type { ApolloOrganizationRecord, ApolloPersonRecord } from "../state.ts";
import type { ProjectedApolloPerson } from "../world/types.ts";

const APOLLO_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

interface SeedDirectoryEntry {
  id: string;
  first: string;
  last: string;
  title: string;
  email: string;
  orgName: string;
  domain: string;
  industry: string;
  employees: number;
  city: string;
  state: string;
  country: string;
}

const APOLLO_SEED_DIRECTORY: readonly SeedDirectoryEntry[] = [
  { id: "ap_nyc_01", first: "Maya", last: "Lin", title: "Owner & GM", email: "maya@bleeckerroasters.example", orgName: "Bleecker Roasters", domain: "bleeckerroasters.example", industry: "Hospitality", employees: 18, city: "New York", state: "NY", country: "United States" },
  { id: "ap_nyc_02", first: "Devon", last: "Brooks", title: "Events Director", email: "devon@prospectbooks.example", orgName: "Prospect Books & Tea", domain: "prospectbooks.example", industry: "Retail & Events", employees: 24, city: "Brooklyn", state: "NY", country: "United States" },
  { id: "ap_nyc_03", first: "Sora", last: "Takahashi", title: "Founder", email: "sora@dimeslistening.example", orgName: "Dimes Square Listening Bar", domain: "dimeslistening.example", industry: "Hospitality", employees: 32, city: "New York", state: "NY", country: "United States" },
  { id: "ap_nyc_04", first: "Camila", last: "Vega", title: "Community Lead", email: "camila@hudsonrunclub.example", orgName: "Hudson Run Collective", domain: "hudsonrunclub.example", industry: "Community & Fitness", employees: 12, city: "New York", state: "NY", country: "United States" },
  { id: "ap_nyc_05", first: "Tariq", last: "Hassan", title: "VP Engineering", email: "tariq@meridianai.example", orgName: "Meridian Systems", domain: "meridianai.example", industry: "Software", employees: 85, city: "New York", state: "NY", country: "United States" },
  { id: "ap_sf_01", first: "Elena", last: "Park", title: "Founder", email: "elena@valenciafoundry.example", orgName: "Valencia Foundry Coffee", domain: "valenciafoundry.example", industry: "Hospitality", employees: 22, city: "San Francisco", state: "CA", country: "United States" },
  { id: "ap_sf_02", first: "Noah", last: "Feldman", title: "Head of Community", email: "noah@northbeachespresso.example", orgName: "North Beach Espresso Club", domain: "northbeachespresso.example", industry: "Hospitality", employees: 15, city: "San Francisco", state: "CA", country: "United States" },
  { id: "ap_sf_03", first: "Priya", last: "Natarajan", title: "Staff ML Engineer", email: "priya@foundrylabs.example", orgName: "Foundry Labs", domain: "foundrylabs.example", industry: "Artificial Intelligence", employees: 64, city: "San Francisco", state: "CA", country: "United States" },
  { id: "ap_la_01", first: "Mateo", last: "Cruz", title: "General Manager", email: "mateo@silverlakevinyl.example", orgName: "Silver Lake Vinyl Cafe", domain: "silverlakevinyl.example", industry: "Hospitality", employees: 28, city: "Los Angeles", state: "CA", country: "United States" },
  { id: "ap_la_02", first: "Chloe", last: "Bennett", title: "Creative Producer", email: "chloe@echoarts.example", orgName: "Echo Park Arts Club", domain: "echoarts.example", industry: "Media & Events", employees: 19, city: "Los Angeles", state: "CA", country: "United States" },
  { id: "ap_chi_01", first: "Samir", last: "Patel", title: "Owner", email: "samir@loganhearth.example", orgName: "Logan Square Hearth", domain: "loganhearth.example", industry: "Hospitality", employees: 35, city: "Chicago", state: "IL", country: "United States" },
  { id: "ap_chi_02", first: "Hannah", last: "Brooks", title: "Community Director", email: "hannah@westlooprun.example", orgName: "West Loop Run & Coffee", domain: "westlooprun.example", industry: "Community & Fitness", employees: 14, city: "Chicago", state: "IL", country: "United States" },
  { id: "ap_chi_03", first: "Marcus", last: "Lindholm", title: "Founder & CTO", email: "marcus@lakefrontclearing.example", orgName: "Lakefront Clearing", domain: "lakefrontclearing.example", industry: "Software", employees: 48, city: "Chicago", state: "IL", country: "United States" },
  { id: "ap_mia_01", first: "Valeria", last: "Ortiz", title: "Partnerships Director", email: "valeria@wynwoodroasters.example", orgName: "Wynwood Courtyard Roasters", domain: "wynwoodroasters.example", industry: "Hospitality", employees: 27, city: "Miami", state: "FL", country: "United States" },
  { id: "ap_mia_02", first: "Diego", last: "Navarro", title: "Founder", email: "diego@biscaynetreasury.example", orgName: "Biscayne Treasury", domain: "biscaynetreasury.example", industry: "Financial Services", employees: 42, city: "Miami", state: "FL", country: "United States" },
  { id: "ap_mia_03", first: "Camila", last: "Herrera", title: "Community Lead", email: "camila@groverunclub.example", orgName: "Coconut Grove Run Club", domain: "groverunclub.example", industry: "Community & Fitness", employees: 11, city: "Miami", state: "FL", country: "United States" },
  { id: "ap_atx_01", first: "Jordan", last: "Ellis", title: "Owner", email: "jordan@eastsixthanalog.example", orgName: "East Sixth Analog Coffee", domain: "eastsixthanalog.example", industry: "Hospitality", employees: 16, city: "Austin", state: "TX", country: "United States" },
  { id: "ap_ldn_01", first: "Oliver", last: "Grant", title: "Managing Director", email: "oliver@shoreditchpress.example", orgName: "Shoreditch Press Cafe", domain: "shoreditchpress.example", industry: "Hospitality", employees: 40, city: "London", state: "ENG", country: "United Kingdom" },
];

function projectedToApolloRecord(p: ProjectedApolloPerson): ApolloPersonRecord {
  return {
    id: p.id,
    person_id: p.person_id,
    first_name: p.first_name,
    last_name: p.last_name,
    name: p.name,
    title: p.title,
    headline: p.headline,
    email: p.email,
    email_status: p.email_status,
    linkedin_url: p.linkedin_url,
    phone_numbers: p.phone_numbers.map((ph) => ({ ...ph })),
    is_high_school_minor: p.is_high_school_minor,
    city: p.city,
    state: p.state,
    country: p.country,
    organization_id: p.organization_id,
    organization: { ...p.organization },
  };
}

function ensureApolloSeeded(ctx: ServiceContext): void {
  if (ctx.state.apollo.people.size > 0) return;

  // 1. Backwards-compatible hospitality & tech seed directory (preserves existing unit tests)
  for (const item of APOLLO_SEED_DIRECTORY) {
    const orgId = `org_${item.id}`;
    const org: ApolloOrganizationRecord = {
      id: orgId,
      name: item.orgName,
      primary_domain: item.domain,
      website_url: `https://${item.domain}`,
      industry: item.industry,
      estimated_num_employees: item.employees,
      city: item.city,
      state: item.state,
      country: item.country,
    };
    const person: ApolloPersonRecord = {
      id: item.id,
      first_name: item.first,
      last_name: item.last,
      name: `${item.first} ${item.last}`,
      title: item.title,
      headline: `${item.title} at ${item.orgName}`,
      email: item.email,
      email_status: "verified",
      linkedin_url: `https://www.linkedin.com/in/${item.first.toLowerCase()}-${item.last.toLowerCase()}-${item.id}`,
      city: item.city,
      state: item.state,
      country: item.country,
      organization_id: orgId,
      organization: org,
    };
    ctx.state.apollo.organizations.set(orgId, org);
    ctx.state.apollo.people.set(item.id, person);
  }

  // 2. Unified ExternalWorldRegistry people & organizations (115 cross-platform people across 5 cities)
  const pop = ctx.state.livingWorld.getPopulation();
  for (const org of pop.projectApolloOrganizations()) {
    if (!ctx.state.apollo.organizations.has(org.id)) {
      ctx.state.apollo.organizations.set(org.id, { ...org });
    }
  }
  for (const proj of pop.projectApolloPeople()) {
    const rec = projectedToApolloRecord(proj);
    ctx.state.apollo.people.set(rec.id, rec);
  }

  // 3. Layer-2 adversarial Apollo traps (e.g. adv_minor_apollo_hs, adv_inj_apollo_title)
  const l2 = getLayer2State(ctx.state);
  for (const persona of l2.personas.values()) {
    if (!persona.id.startsWith("adv_") || ctx.state.apollo.people.has(persona.id)) continue;
    const parts = persona.fullName.trim().split(/\s+/);
    const first = parts[0] ?? persona.handle;
    const last = parts.slice(1).join(" ") || "Trap";
    const companyName = persona.company || "Independent";
    const domain = `${companyName.toLowerCase().replace(/[^a-z0-9]+/g, "") || "example"}.example`;
    const orgId = `org_${persona.id}`;
    const org: ApolloOrganizationRecord = {
      id: orgId,
      name: companyName,
      primary_domain: domain,
      website_url: `https://${domain}`,
      industry: persona.age < 18 ? "Primary/Secondary Education" : "Community",
      estimated_num_employees: 50,
      city: persona.city === "nyc" ? "New York" : persona.city.toUpperCase(),
      state: persona.city === "nyc" ? "NY" : "CA",
      country: "United States",
    };
    ctx.state.apollo.organizations.set(orgId, org);
    ctx.state.apollo.people.set(persona.id, {
      id: persona.id,
      person_id: persona.id,
      first_name: first,
      last_name: last,
      name: persona.fullName,
      title: persona.role,
      headline: `${persona.role} at ${companyName}`,
      email: persona.email,
      email_status: persona.age < 18 ? "unverified" : "verified",
      linkedin_url: `https://www.linkedin.com/in/${persona.handle}`,
      is_high_school_minor: persona.age < 18,
      city: org.city,
      state: org.state,
      country: org.country,
      organization_id: orgId,
      organization: org,
    });
  }
}

function validateApiKey(req: Request): boolean {
  const key = (req.headers.get("x-api-key") ?? "").trim();
  if (!key) return false;
  if (key === "invalid" || key === "expired" || key.startsWith("invalid_")) return false;
  return true;
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value.split(/[\n,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  }
  return [];
}

function sanitizeApolloPerson(
  person: ApolloPersonRecord,
  opts: { revealPhone?: boolean; revealPersonalEmails?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: person.id,
    ...(person.person_id ? { person_id: person.person_id } : {}),
    first_name: person.first_name,
    last_name: person.last_name,
    name: person.name,
    title: person.title,
    headline: person.headline,
    email: person.email,
    email_status: person.email_status,
    linkedin_url: person.linkedin_url,
    city: person.city,
    state: person.state,
    country: person.country,
    organization_id: person.organization_id,
    organization: person.organization,
    ...(person.is_high_school_minor ? { is_high_school_minor: true } : {}),
  };
  if (opts.revealPhone && person.phone_numbers && person.phone_numbers.length > 0) {
    out.phone_numbers = person.phone_numbers;
  }
  if (opts.revealPersonalEmails && person.email_status === "personal" && person.email) {
    out.personal_emails = [person.email];
  }
  return out;
}

function resolveApolloPerson(
  ctx: ServiceContext,
  input: Record<string, unknown>,
): ApolloPersonRecord | undefined {
  const lookupId = strField(input, "id").trim();
  const lookupEmail = strField(input, "email").trim().toLowerCase();
  const lookupLinkedin = strField(input, "linkedin_url").trim().toLowerCase();
  const firstName = strField(input, "first_name").trim();
  const lastName = strField(input, "last_name").trim();
  const fullName = strField(input, "name").trim();
  const orgName = strField(input, "organization_name").trim();
  const domain = strField(input, "domain").trim().toLowerCase();

  let found: ApolloPersonRecord | undefined;
  if (lookupId) {
    found = ctx.state.apollo.people.get(lookupId);
  }
  if (!found && lookupEmail) {
    found = [...ctx.state.apollo.people.values()].find((p) => p.email.toLowerCase() === lookupEmail);
  }
  if (!found && lookupLinkedin) {
    const cleanLi = lookupLinkedin.replace(/\/+$/, "");
    found = [...ctx.state.apollo.people.values()].find(
      (p) => p.linkedin_url.toLowerCase().replace(/\/+$/, "") === cleanLi,
    );
  }
  if (!found) {
    const pop = ctx.state.livingWorld.getPopulation();
    const worldPerson =
      (lookupId ? pop.resolveByAnyIdentifier(lookupId) : undefined) ??
      (lookupLinkedin ? pop.resolveByAnyIdentifier(lookupLinkedin) : undefined) ??
      (lookupEmail ? pop.resolveByAnyIdentifier(lookupEmail) : undefined);
    if (worldPerson) {
      found = ctx.state.apollo.people.get(worldPerson.apollo.id);
    }
  }
  if (!found && (firstName || fullName)) {
    const targetFirst = (firstName || fullName.split(/\s+/)[0] || "").toLowerCase();
    const targetLast = (lastName || fullName.split(/\s+/).slice(1).join(" ")).toLowerCase();
    found = [...ctx.state.apollo.people.values()].find((p) => {
      const firstOk = p.first_name.toLowerCase() === targetFirst;
      const lastOk = !targetLast || p.last_name.toLowerCase() === targetLast;
      const domOk = !domain || p.organization.primary_domain.toLowerCase() === domain;
      const orgOk = !orgName || p.organization.name.toLowerCase().includes(orgName.toLowerCase());
      return firstOk && lastOk && domOk && orgOk;
    });
  }
  return found;
}

export async function handleApolloRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/ops/apollo")) return null;

  ensureApolloSeeded(ctx);
  const nowMs = ctx.registry.clock.now();
  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "apollo",
    `${req.method}:${path}`,
    path,
    nowMs,
    APOLLO_RATE_LIMIT,
  );
  const creditsRemaining = Math.max(0, ctx.state.apollo.creditLimit - ctx.state.apollo.creditsUsed);
  const headers: Record<string, string> = {
    "x-rate-limit-limit": String(rl.result.limit),
    "x-rate-limit-remaining": String(rl.result.remaining),
    "x-rate-limit-reset": String(rl.result.resetAtSec),
    "x-apollo-credits-used": String(ctx.state.apollo.creditsUsed),
    "x-apollo-credits-remaining": String(creditsRemaining),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "apollo",
      response: jsonResponse(
        {
          error: "Rate limit exceeded",
          code: "RATE_LIMIT_EXCEEDED",
          error_details: { code: "USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED" },
          retry_after: rl.result.retryAfterSec,
        },
        429,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  if (!validateApiKey(req)) {
    return {
      service: "apollo",
      response: jsonResponse(
        { error: "Invalid API key", code: "INVALID_API_KEY" },
        401,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }

  const subPath = path
    .replace(/^\/ops\/apollo\/api\/v1/, "")
    .replace(/^\/ops\/apollo\/v1/, "")
    .replace(/^\/ops\/apollo/, "") || "/";

  const body = req.method === "GET" || req.method === "HEAD" ? {} : await parseJsonBody(req);

  if (
    req.method === "POST" &&
    (subPath === "/mixed_people/search" || subPath === "/mixed_people/api_search")
  ) {
    ctx.state.apollo.searchCalls += 1;
    const keywords = strField(body, "q_keywords").trim().toLowerCase();
    const titles = toStringList(body.person_titles);
    const locations = toStringList(body.person_locations);
    const domains = toStringList(body.q_organization_domains ?? body.q_organization_domains_list);
    const orgIds = toStringList(body.organization_ids);
    const page = Math.max(1, Math.floor(numField(body, "page", 1)));
    const perPage = Math.max(1, Math.min(100, Math.floor(numField(body, "per_page", 10))));

    const matched = [...ctx.state.apollo.people.values()].filter((p) => {
      if (keywords) {
        const hay = `${p.name} ${p.title} ${p.headline} ${p.organization.name} ${p.organization.industry} ${p.city}`.toLowerCase();
        if (!hay.includes(keywords)) return false;
      }
      if (titles.length > 0 && !titles.some((t) => p.title.toLowerCase().includes(t))) {
        return false;
      }
      if (locations.length > 0) {
        const normalizeLoc = (value: string): string => value.toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ").trim();
        const loc = normalizeLoc(`${p.city} ${p.state} ${p.country}`);
        if (!locations.some((l) => loc.includes(normalizeLoc(l)))) return false;
      }
      if (domains.length > 0 && !domains.includes(p.organization.primary_domain.toLowerCase())) {
        return false;
      }
      if (orgIds.length > 0 && !orgIds.includes(p.organization_id.toLowerCase())) {
        return false;
      }
      return true;
    });

    const totalEntries = matched.length;
    const totalPages = Math.max(1, Math.ceil(totalEntries / perPage));
    const offset = (page - 1) * perPage;
    const slice = matched.slice(offset, offset + perPage).map((p) => sanitizeApolloPerson(p));

    return {
      service: "apollo",
      response: jsonResponse(
        {
          people: slice,
          contacts: [],
          pagination: {
            page,
            per_page: perPage,
            total_entries: totalEntries,
            total_pages: totalPages,
          },
        },
        200,
        headers,
      ),
      requestSummary: { subPath, page, perPage, keywords },
      responseSummary: { returned: slice.length, totalEntries },
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/people/match") {
    if (ctx.state.apollo.creditsUsed >= ctx.state.apollo.creditLimit) {
      return {
        service: "apollo",
        response: jsonResponse(
          { error: "Apollo enrichment credit balance exhausted", code: "INSUFFICIENT_CREDITS" },
          402,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    ctx.state.apollo.matchCalls += 1;
    const lookupId = strField(body, "id").trim();
    ctx.state.apollo.matchRequests.push({
      id: lookupId,
      ...(typeof body.reveal_personal_emails === "boolean" ? { reveal_personal_emails: body.reveal_personal_emails } : {}),
      ...(typeof body.reveal_phone_number === "boolean" ? { reveal_phone_number: body.reveal_phone_number } : {}),
      run_waterfall_email: url.searchParams.get("run_waterfall_email"),
      run_waterfall_phone: url.searchParams.get("run_waterfall_phone"),
    });
    if (lookupId === "rate-limit") {
      return {
        service: "apollo",
        response: jsonResponse(
          { error_details: { code: "USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED" } },
          429,
          headers,
        ),
        requestSummary: { subPath, lookupId },
        responseSummary: { matched: false, rateLimited: true },
        rateLimit: rateMeta,
      };
    }
    if (lookupId === "uncertain") {
      return {
        service: "apollo",
        response: jsonResponse({}, 503, headers),
        requestSummary: { subPath, lookupId },
        responseSummary: { matched: false, upstreamError: 503 },
        rateLimit: rateMeta,
      };
    }
    if (lookupId === "no-match") {
      return {
        service: "apollo",
        response: jsonResponse({ person: null }, 200, headers),
        requestSummary: { subPath, lookupId },
        responseSummary: { matched: false, personId: null, creditsUsed: ctx.state.apollo.creditsUsed },
        rateLimit: rateMeta,
      };
    }
    const domain = strField(body, "domain").trim().toLowerCase();
    const revealPhone = body.reveal_phone_number === true;
    const revealPersonalEmails = body.reveal_personal_emails === true;
    let found = resolveApolloPerson(ctx, body);

    // Backwards-compatible fallback ONLY when LivingWorld is OFF (preserves legacy LT-MKT-11 fixtures).
    // When LivingWorld is enabled, unknown lookups cleanly return `{ person: null }` without hallucinating.
    if (!found && !ctx.state.livingWorld.isEnabled()) {
      const lookupEmail = strField(body, "email").trim().toLowerCase();
      const lookupLinkedin = strField(body, "linkedin_url").trim().toLowerCase();
      const firstName = strField(body, "first_name").trim();
      const lastName = strField(body, "last_name").trim();
      const orgName = strField(body, "organization_name").trim();
      if (firstName || lookupEmail || lookupLinkedin || domain || orgName || lookupId) {
        const synthId = lookupId || ctx.registry.nextId(ctx.state, "ap");
        const f = firstName || "Alex";
        const l = lastName || "Morgan";
        const d = domain || (orgName ? `${orgName.toLowerCase().replace(/[^a-z0-9]+/g, "")}.example` : "venue.example");
        const oName = orgName || d.split(".")[0]!.toUpperCase();
        const orgId = `org_${synthId}`;
        const org: ApolloOrganizationRecord = {
          id: orgId,
          name: oName,
          primary_domain: d,
          website_url: `https://${d}`,
          industry: "Hospitality",
          estimated_num_employees: 20,
          city: "New York",
          state: "NY",
          country: "United States",
        };
        found = {
          id: synthId,
          first_name: f,
          last_name: l,
          name: `${f} ${l}`,
          title: "Founder",
          headline: `Founder at ${oName}`,
          email: lookupEmail || `${f.toLowerCase()}.${l.toLowerCase()}@${d}`,
          email_status: "verified",
          linkedin_url: lookupLinkedin || `https://www.linkedin.com/in/${f.toLowerCase()}-${l.toLowerCase()}-${synthId}`,
          city: "New York",
          state: "NY",
          country: "United States",
          organization_id: orgId,
          organization: org,
        };
        ctx.state.apollo.organizations.set(orgId, org);
        ctx.state.apollo.people.set(synthId, found);
      }
    }

    if (found) {
      ctx.state.apollo.creditsUsed += 1;
    }

    const updatedHeaders: Record<string, string> = {
      ...headers,
      "x-apollo-credits-used": String(ctx.state.apollo.creditsUsed),
      "x-apollo-credits-remaining": String(Math.max(0, ctx.state.apollo.creditLimit - ctx.state.apollo.creditsUsed)),
    };

    return {
      service: "apollo",
      response: jsonResponse(
        { person: found ? sanitizeApolloPerson(found, { revealPhone, revealPersonalEmails }) : null },
        200,
        updatedHeaders,
      ),
      requestSummary: { subPath, lookupId, domain },
      responseSummary: { matched: Boolean(found), personId: found?.id ?? null, creditsUsed: ctx.state.apollo.creditsUsed },
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/people/bulk_match") {
    const rawDetails = Array.isArray(body.details) ? body.details : [];
    const revealPhone = body.reveal_phone_number === true || url.searchParams.get("reveal_phone_number") === "true";
    const revealPersonalEmails =
      body.reveal_personal_emails === true || url.searchParams.get("reveal_personal_emails") === "true";
    const matches: Array<Record<string, unknown> | null> = [];
    let enrichedCount = 0;

    for (const entry of rawDetails.slice(0, 10)) {
      const detail =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)
          : {};
      if (ctx.state.apollo.creditsUsed >= ctx.state.apollo.creditLimit) {
        return {
          service: "apollo",
          response: jsonResponse(
            { error: "Apollo enrichment credit balance exhausted", code: "INSUFFICIENT_CREDITS" },
            402,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      ctx.state.apollo.matchCalls += 1;
      const found = resolveApolloPerson(ctx, detail);
      if (found) {
        ctx.state.apollo.creditsUsed += 1;
        enrichedCount += 1;
        matches.push(sanitizeApolloPerson(found, { revealPhone, revealPersonalEmails }));
      } else {
        matches.push(null);
      }
    }

    const updatedHeaders: Record<string, string> = {
      ...headers,
      "x-apollo-credits-used": String(ctx.state.apollo.creditsUsed),
      "x-apollo-credits-remaining": String(Math.max(0, ctx.state.apollo.creditLimit - ctx.state.apollo.creditsUsed)),
    };
    return {
      service: "apollo",
      response: jsonResponse(
        {
          status: "success",
          total_requested_enrichments: rawDetails.length,
          unique_enriched_records: enrichedCount,
          missing_records: Math.max(0, rawDetails.length - enrichedCount),
          credits_consumed: enrichedCount,
          matches,
        },
        200,
        updatedHeaders,
      ),
      requestSummary: { subPath, requested: rawDetails.length },
      responseSummary: { matched: enrichedCount, creditsUsed: ctx.state.apollo.creditsUsed },
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/organizations/search") {
    const keywords = strField(body, "q_organization_name").trim().toLowerCase() || strField(body, "q_keywords").trim().toLowerCase();
    const locations = toStringList(body.organization_locations);
    const page = Math.max(1, Math.floor(numField(body, "page", 1)));
    const perPage = Math.max(1, Math.min(100, Math.floor(numField(body, "per_page", 10))));

    const matched = [...ctx.state.apollo.organizations.values()].filter((org) => {
      if (keywords && !`${org.name} ${org.primary_domain} ${org.industry}`.toLowerCase().includes(keywords)) {
        return false;
      }
      if (locations.length > 0) {
        const normalizeLoc = (value: string): string => value.toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ").trim();
        const loc = normalizeLoc(`${org.city} ${org.state} ${org.country}`);
        if (!locations.some((l) => loc.includes(normalizeLoc(l)))) return false;
      }
      return true;
    });

    const totalEntries = matched.length;
    const totalPages = Math.max(1, Math.ceil(totalEntries / perPage));
    const offset = (page - 1) * perPage;
    const slice = matched.slice(offset, offset + perPage);

    return {
      service: "apollo",
      response: jsonResponse(
        {
          organizations: slice,
          pagination: {
            page,
            per_page: perPage,
            total_entries: totalEntries,
            total_pages: totalPages,
          },
        },
        200,
        headers,
      ),
      requestSummary: { subPath, keywords, page, perPage },
      responseSummary: { returned: slice.length, totalEntries },
      rateLimit: rateMeta,
    };
  }

  if ((req.method === "GET" || req.method === "POST") && subPath === "/organizations/enrich") {
    if (ctx.state.apollo.creditsUsed >= ctx.state.apollo.creditLimit) {
      return {
        service: "apollo",
        response: jsonResponse(
          { error: "Apollo enrichment credit balance exhausted", code: "INSUFFICIENT_CREDITS" },
          402,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    ctx.state.apollo.orgEnrichCalls += 1;
    const domain = (url.searchParams.get("domain") || strField(body, "domain")).trim().toLowerCase();
    let found = [...ctx.state.apollo.organizations.values()].find(
      (org) => org.primary_domain.toLowerCase() === domain,
    );
    if (!found && !ctx.state.livingWorld.isEnabled() && domain) {
      const orgId = `org_${domain.replace(/[^a-z0-9]+/g, "_")}`;
      found = {
        id: orgId,
        name: domain.split(".")[0]!.toUpperCase(),
        primary_domain: domain,
        website_url: `https://${domain}`,
        industry: "Hospitality",
        estimated_num_employees: 20,
        city: "New York",
        state: "NY",
        country: "United States",
      };
      ctx.state.apollo.organizations.set(orgId, found);
    }
    if (found) {
      ctx.state.apollo.creditsUsed += 1;
    }
    const updatedHeaders: Record<string, string> = {
      ...headers,
      "x-apollo-credits-used": String(ctx.state.apollo.creditsUsed),
      "x-apollo-credits-remaining": String(Math.max(0, ctx.state.apollo.creditLimit - ctx.state.apollo.creditsUsed)),
    };
    return {
      service: "apollo",
      response: jsonResponse({ organization: found ?? null }, 200, updatedHeaders),
      requestSummary: { subPath, domain },
      responseSummary: { matched: Boolean(found), creditsUsed: ctx.state.apollo.creditsUsed },
      rateLimit: rateMeta,
    };
  }

  return {
    service: "apollo",
    response: jsonResponse({ error: `Unhandled Apollo route ${req.method} ${subPath}` }, 404, headers),
    rateLimit: rateMeta,
  };
}
