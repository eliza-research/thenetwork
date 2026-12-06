import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { ApolloOrganizationRecord, ApolloPersonRecord } from "../state.ts";
import { getCitizensRegistry, resolveCitizen, type ExternalCitizen } from "./citizens.ts";

const APOLLO_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

function apolloCityDisplay(city: ExternalCitizen["city"]): string {
  switch (city) {
    case "nyc":
      return "New York";
    case "sf":
      return "San Francisco";
    case "la":
      return "Los Angeles";
    case "chicago":
      return "Chicago";
    case "miami":
      return "Miami";
    case "austin":
      return "Austin";
    case "london":
      return "London";
  }
}

function citizenToApolloRecord(c: ExternalCitizen): { org: ApolloOrganizationRecord; person: ApolloPersonRecord } {
  const orgId = `org_${c.identities.apolloPersonId}`;
  const cityLabel = apolloCityDisplay(c.city);
  const org: ApolloOrganizationRecord = {
    id: orgId,
    name: c.company,
    primary_domain: c.companyDomain,
    website_url: `https://${c.companyDomain}`,
    industry: c.companyIndustry,
    estimated_num_employees: c.companyEmployees,
    city: cityLabel,
    state: c.stateCode,
    country: c.country,
  };
  const person: ApolloPersonRecord = {
    id: c.identities.apolloPersonId,
    citizen_id: c.citizenId,
    first_name: c.firstName,
    last_name: c.lastName,
    name: c.name,
    title: c.role,
    headline: `${c.role} at ${c.company}`,
    email: c.identities.email,
    email_status: c.identities.emailStatus,
    linkedin_url: c.identities.linkedinUrl,
    city: cityLabel,
    state: c.stateCode,
    country: c.country,
    organization_id: orgId,
    organization: org,
    phone_numbers: [
      {
        raw_number: c.identities.phone,
        sanitized_number: c.identities.phone,
        type: c.archetype === "catfish_sybil_fraud" ? "voip" : "mobile",
        status: "valid_number",
      },
    ],
  };
  return { org, person };
}

function ensureApolloSeeded(ctx: ServiceContext): void {
  const reg = getCitizensRegistry(ctx.state);
  if (ctx.state.apollo.people.size >= reg.citizens.size) return;
  for (const citizen of reg.citizens.values()) {
    if (ctx.state.apollo.people.has(citizen.identities.apolloPersonId)) continue;
    const { org, person } = citizenToApolloRecord(citizen);
    ctx.state.apollo.organizations.set(org.id, org);
    ctx.state.apollo.people.set(person.id, person);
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
  options?: { revealPhone?: boolean },
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: person.id,
    ...(person.citizen_id ? { citizen_id: person.citizen_id } : {}),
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
  };
  if (options?.revealPhone && person.phone_numbers && person.phone_numbers.length > 0) {
    out.phone_numbers = person.phone_numbers;
  }
  return out;
}

function findApolloPerson(
  ctx: ServiceContext,
  lookup: {
    id?: string;
    email?: string;
    linkedinUrl?: string;
    firstName?: string;
    lastName?: string;
    orgName?: string;
    domain?: string;
  },
): ApolloPersonRecord | undefined {
  const lookupId = (lookup.id ?? "").trim();
  const lookupEmail = (lookup.email ?? "").trim().toLowerCase();
  const lookupLinkedin = (lookup.linkedinUrl ?? "").trim().toLowerCase();
  const firstName = (lookup.firstName ?? "").trim();
  const lastName = (lookup.lastName ?? "").trim();
  const orgName = (lookup.orgName ?? "").trim();
  const domain = (lookup.domain ?? "").trim().toLowerCase();

  let found: ApolloPersonRecord | undefined;
  if (lookupId) {
    found = ctx.state.apollo.people.get(lookupId);
  }
  if (!found && (lookupId || lookupEmail || lookupLinkedin)) {
    const citizen = resolveCitizen(ctx.state, {
      citizenId: lookupId || undefined,
      apolloPersonId: lookupId || undefined,
      email: lookupEmail || undefined,
      linkedinUrl: lookupLinkedin || undefined,
      linkedinHandle: lookupLinkedin || undefined,
    });
    if (citizen) {
      found = ctx.state.apollo.people.get(citizen.identities.apolloPersonId);
      if (!found) {
        const rec = citizenToApolloRecord(citizen);
        ctx.state.apollo.organizations.set(rec.org.id, rec.org);
        ctx.state.apollo.people.set(rec.person.id, rec.person);
        found = rec.person;
      }
    }
  }
  if (!found && lookupEmail) {
    found = [...ctx.state.apollo.people.values()].find((p) => p.email.toLowerCase() === lookupEmail);
  }
  if (!found && lookupLinkedin) {
    const normLi = lookupLinkedin.replace(/\/+$/, "");
    found = [...ctx.state.apollo.people.values()].find(
      (p) => p.linkedin_url.toLowerCase().replace(/\/+$/, "") === normLi,
    );
  }
  if (!found && firstName) {
    found = [...ctx.state.apollo.people.values()].find((p) => {
      const firstOk = p.first_name.toLowerCase() === firstName.toLowerCase();
      const lastOk = !lastName || p.last_name.toLowerCase() === lastName.toLowerCase();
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
    const lookupEmail = strField(body, "email").trim().toLowerCase();
    const lookupLinkedin = strField(body, "linkedin_url").trim().toLowerCase();
    const firstName = strField(body, "first_name").trim();
    const lastName = strField(body, "last_name").trim();
    const orgName = strField(body, "organization_name").trim();
    const domain = strField(body, "domain").trim().toLowerCase();
    const revealPhone = body.reveal_phone_number === true;

    let found = findApolloPerson(ctx, {
      id: lookupId,
      email: lookupEmail,
      linkedinUrl: lookupLinkedin,
      firstName,
      lastName,
      orgName,
      domain,
    });

    if (!found && (firstName || lookupEmail || lookupLinkedin || domain || orgName || lookupId)) {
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

    if (found) {
      const creditCost = 1 + (revealPhone && found.phone_numbers?.length ? 1 : 0);
      if (ctx.state.apollo.creditsUsed + creditCost > ctx.state.apollo.creditLimit) {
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
      ctx.state.apollo.creditsUsed += creditCost;
    }

    const updatedHeaders: Record<string, string> = {
      ...headers,
      "x-apollo-credits-used": String(ctx.state.apollo.creditsUsed),
      "x-apollo-credits-remaining": String(Math.max(0, ctx.state.apollo.creditLimit - ctx.state.apollo.creditsUsed)),
    };

    return {
      service: "apollo",
      response: jsonResponse(
        { person: found ? sanitizeApolloPerson(found, { revealPhone }) : null },
        200,
        updatedHeaders,
      ),
      requestSummary: { subPath, lookupId, domain, revealPhone },
      responseSummary: { matched: Boolean(found), personId: found?.id ?? null, creditsUsed: ctx.state.apollo.creditsUsed },
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/people/bulk_match") {
    const details = Array.isArray(body.details) ? (body.details as Array<Record<string, unknown>>) : [];
    const revealPhone = body.reveal_phone_number === true;
    const matches: Array<Record<string, unknown> | null> = [];
    for (const item of details) {
      if (ctx.state.apollo.creditsUsed >= ctx.state.apollo.creditLimit) {
        return {
          service: "apollo",
          response: jsonResponse(
            { error: "Apollo enrichment credit balance exhausted", code: "INSUFFICIENT_CREDITS", matches },
            402,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      ctx.state.apollo.matchCalls += 1;
      const found = findApolloPerson(ctx, {
        id: strField(item, "id"),
        email: strField(item, "email"),
        linkedinUrl: strField(item, "linkedin_url"),
        firstName: strField(item, "first_name"),
        lastName: strField(item, "last_name"),
        orgName: strField(item, "organization_name"),
        domain: strField(item, "domain"),
      });
      if (found) {
        const creditCost = 1 + (revealPhone && found.phone_numbers?.length ? 1 : 0);
        ctx.state.apollo.creditsUsed += creditCost;
        matches.push(sanitizeApolloPerson(found, { revealPhone }));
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
          total_requested_enrichments: details.length,
          unique_enriched_records: matches.filter(Boolean).length,
          missing_records: matches.filter((m) => m === null).length,
          credits_consumed: ctx.state.apollo.creditsUsed,
          matches,
        },
        200,
        updatedHeaders,
      ),
      requestSummary: { subPath, requested: details.length, revealPhone },
      responseSummary: { matched: matches.filter(Boolean).length, creditsUsed: ctx.state.apollo.creditsUsed },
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
    ctx.state.apollo.orgEnrichCalls += 1;
    const domain = (url.searchParams.get("domain") || strField(body, "domain")).trim().toLowerCase();
    let found = [...ctx.state.apollo.organizations.values()].find(
      (org) => org.primary_domain.toLowerCase() === domain,
    );
    if (!found && domain) {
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
    return {
      service: "apollo",
      response: jsonResponse({ organization: found ?? null }, 200, headers),
      requestSummary: { subPath, domain },
      responseSummary: { matched: Boolean(found) },
      rateLimit: rateMeta,
    };
  }

  return {
    service: "apollo",
    response: jsonResponse({ error: `Unhandled Apollo route ${req.method} ${subPath}` }, 404, headers),
    rateLimit: rateMeta,
  };
}
