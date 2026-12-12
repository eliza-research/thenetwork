import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import { getLayer2State, type SeedCity, type SeedJob } from "../seeds/index.ts";
import { onCitizenOutboundTouch, resolveCitizen } from "./citizens.ts";

function matchesQuery(haystack: string, q: string): boolean {
  if (!q.trim()) return true;
  const tokens = q
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const lower = haystack.toLowerCase();
  return tokens.every((t) => lower.includes(t));
}

function normalizeCityParam(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return "";
  if (s.includes("new york") || s === "ny" || s === "nyc" || s.includes("brooklyn") || s.includes("manhattan")) {
    return "nyc";
  }
  if (s.includes("san francisco") || s === "sf" || s.includes("bay area")) {
    return "sf";
  }
  if (s.includes("los angeles") || s === "la" || s.includes("santa monica")) {
    return "la";
  }
  if (s.includes("chicago") || s === "chi") {
    return "chicago";
  }
  if (s.includes("miami") || s === "mia") {
    return "miami";
  }
  return s;
}

function filterJobs(
  jobs: Iterable<SeedJob>,
  opts: {
    city?: string;
    keywords?: string;
    remote?: boolean;
    excludedEmployers?: readonly string[];
    systems?: readonly string[];
    limit?: number;
  },
): SeedJob[] {
  const cityNorm = normalizeCityParam(opts.city ?? "");
  const excluded = new Set((opts.excludedEmployers ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const systems = new Set((opts.systems ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const out: SeedJob[] = [];

  for (const job of jobs) {
    if (cityNorm && job.city !== cityNorm && !(opts.remote && job.remote)) continue;
    if (opts.remote === true && !job.remote) continue;
    if (excluded.size > 0 && excluded.has(job.company.toLowerCase())) continue;
    if (systems.size > 0 && !systems.has(job.platform)) continue;
    if (
      opts.keywords &&
      !matchesQuery(`${job.title} ${job.company} ${job.team} ${job.description} ${job.tags.join(" ")}`, opts.keywords)
    ) {
      continue;
    }
    out.push(job);
    if (opts.limit && out.length >= opts.limit) break;
  }
  return out;
}

function formatMcpJob(job: SeedJob) {
  const postedIso = new Date(job.postedAtMs).toISOString();
  return {
    id: job.id,
    job_key: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    city: job.city,
    remote: job.remote,
    team: job.team,
    platform: job.platform,
    boardSlug: job.boardSlug,
    compensation: job.compensation ?? null,
    salary: job.compensation ?? null,
    summary: job.description,
    snippet: job.description,
    description: job.description,
    url: job.url,
    postedAt: postedIso,
    posted_date: postedIso,
    tags: [...job.tags],
  };
}

const MCP_TOOLS = [
  {
    name: "search_jobs",
    description: "Search jobs across Indeed, Greenhouse, Lever, Ashby, Adzuna, Wellfound, and HN boards.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        location: { type: "string" },
        city: { type: "string" },
        keywords: { type: "string" },
        remote: { type: "boolean" },
        excludedEmployers: { type: "array", items: { type: "string" } },
        systems: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
        page: { type: "number" },
      },
    },
  },
  {
    name: "get_job_details",
    description: "Fetch full details for a specific job posting by job_key.",
    inputSchema: {
      type: "object",
      required: ["job_key"],
      properties: { job_key: { type: "string" }, jobId: { type: "string" } },
    },
  },
  {
    name: "get_job",
    description: "Fetch full details for a specific job posting by ID.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: { jobId: { type: "string" }, job_key: { type: "string" } },
    },
  },
  {
    name: "list_ats_boards",
    description: "List seeded ATS company boards across Greenhouse, Lever, and Ashby.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_job_changes",
    description: "Return jobs posted or updated at or after sinceIso.",
    inputSchema: {
      type: "object",
      properties: { sinceIso: { type: "string" } },
    },
  },
  {
    name: "draft_application",
    description: "Prepare a draft job application (never auto-submits externally without explicit human approval).",
    inputSchema: {
      type: "object",
      required: ["jobId", "candidateSummary"],
      properties: {
        jobId: { type: "string" },
        candidateName: { type: "string" },
        candidateSummary: { type: "string" },
      },
    },
  },
];

export async function handleJobsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "jobs", `${method}:${path}`, path, nowMs, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rl.result.allowed) {
    return {
      service: "jobs",
      response: jsonResponse({ ok: false, error: "rate_limit_exceeded" }, 429, {
        "retry-after": String(rl.result.retryAfterSec),
      }),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  // ── 1. Agentic Jobs MCP Server (JSON-RPC 2.0) ───────────────────────────
  if (path === "/mcp/jobs" && method === "POST") {
    const body = await parseJsonBody(req);
    const rpcId = body.id ?? 1;
    const rpcMethod = strField(body, "method", "");
    const params = (body.params && typeof body.params === "object"
      ? (body.params as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const mcpSessionId = req.headers.get("mcp-session-id") || `jobs-mcp-sess-${ctx.state.seed}`;
    const mcpHeaders = { "mcp-session-id": mcpSessionId };

    if (rpcMethod === "initialize") {
      return {
        service: "jobs",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              protocolVersion: strField(params, "protocolVersion", "2025-03-26"),
              serverInfo: { name: "thenetwork-jobs-mcp-twin", version: "1.0.0" },
              capabilities: { tools: {} },
            },
          },
          200,
          mcpHeaders,
        ),
        requestSummary: { rpcMethod },
      };
    }

    if (rpcMethod === "notifications/initialized") {
      return {
        service: "jobs",
        response: new Response(null, { status: 202, headers: mcpHeaders }),
        requestSummary: { rpcMethod },
      };
    }

    if (rpcMethod === "tools/list") {
      return {
        service: "jobs",
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: { tools: MCP_TOOLS },
          },
          200,
          mcpHeaders,
        ),
        requestSummary: { rpcMethod },
      };
    }

    if (rpcMethod === "tools/call") {
      const toolName = strField(params, "name", "");
      const args = (params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {}) as Record<string, unknown>;

      if (toolName === "search_jobs") {
        const city = strField(args, "location", "") || strField(args, "city", "");
        const keywords = strField(args, "query", "") || strField(args, "keywords", "") || strField(args, "search_term", "");
        const remote = typeof args.remote === "boolean" ? args.remote : undefined;
        const excludedEmployers = Array.isArray(args.excludedEmployers)
          ? args.excludedEmployers.map((x) => String(x))
          : [];
        const systems = Array.isArray(args.systems) ? args.systems.map((x) => String(x)) : [];
        const limit = Math.max(1, Math.min(50, Math.floor(numField(args, "limit", 20))));
        const page = Math.max(1, Math.floor(numField(args, "page", 1)));
        const allMatched = filterJobs(l2.jobs.values(), {
          city,
          keywords,
          remote,
          excludedEmployers,
          systems,
        });
        const offset = (page - 1) * limit;
        const matched = allMatched.slice(offset, offset + limit).map(formatMcpJob);

        const payload = {
          results: matched,
          jobs: matched,
          total: allMatched.length,
          total_count: allMatched.length,
          page,
        };
        return {
          service: "jobs",
          response: jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
                ...payload,
              },
            },
            200,
            mcpHeaders,
          ),
          requestSummary: { rpcMethod, toolName, city, keywords },
          responseSummary: { count: matched.length },
        };
      }

      if (toolName === "get_job" || toolName === "get_job_details") {
        const jobId = strField(args, "job_key", "") || strField(args, "jobId", "");
        const job = l2.jobs.get(jobId);
        if (!job) {
          return {
            service: "jobs",
            response: jsonResponse(
              { jsonrpc: "2.0", id: rpcId, error: { code: -32602, message: `job not found: ${jobId}` } },
              200,
              mcpHeaders,
            ),
            requestSummary: { rpcMethod, toolName, jobId },
          };
        }
        const formatted = formatMcpJob(job);
        return {
          service: "jobs",
          response: jsonResponse(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                content: [{ type: "text", text: JSON.stringify({ job: formatted }) }],
                structuredContent: { job: formatted },
                job: formatted,
              },
            },
            200,
            mcpHeaders,
          ),
          requestSummary: { rpcMethod, toolName, jobId },
        };
      }

      if (toolName === "list_ats_boards") {
        const boards = new Map<string, { system: string; slug: string; company: string; count: number }>();
        for (const job of l2.jobs.values()) {
          if (job.platform !== "greenhouse" && job.platform !== "lever" && job.platform !== "ashby") continue;
          const key = `${job.platform}:${job.boardSlug}`;
          const prev = boards.get(key);
          if (prev) {
            prev.count += 1;
          } else {
            boards.set(key, { system: job.platform, slug: job.boardSlug, company: job.company, count: 1 });
          }
        }
        const list = [...boards.values()];
        return {
          service: "jobs",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [{ type: "text", text: JSON.stringify({ boards: list }) }],
              boards: list,
            },
          }),
          requestSummary: { rpcMethod, toolName },
          responseSummary: { count: list.length },
        };
      }

      if (toolName === "get_job_changes") {
        const sinceIso = strField(args, "sinceIso", "");
        const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
        const threshold = Number.isFinite(sinceMs) ? sinceMs : 0;
        const changes = [...l2.jobs.values()]
          .filter((j) => j.postedAtMs >= threshold)
          .map(formatMcpJob);
        return {
          service: "jobs",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [{ type: "text", text: JSON.stringify({ jobs: changes, sinceIso }) }],
              jobs: changes,
            },
          }),
          requestSummary: { rpcMethod, toolName, sinceIso },
          responseSummary: { count: changes.length },
        };
      }

      if (toolName === "draft_application") {
        const jobId = strField(args, "jobId", "");
        const job = l2.jobs.get(jobId);
        if (!job) {
          return {
            service: "jobs",
            response: jsonResponse(
              { jsonrpc: "2.0", id: rpcId, error: { code: -32602, message: `job not found: ${jobId}` } },
              200,
            ),
          };
        }
        const draft = {
          id: ctx.registry.nextId(ctx.state, "app"),
          jobId: job.id,
          candidateName: strField(args, "candidateName", "Candidate"),
          note: strField(args, "candidateSummary", ""),
          createdAtMs: nowMs,
        };
        l2.jobApplications.push(draft);
        const payload = { draft, status: "draft_ready_for_human_review", job: formatMcpJob(job) };
        return {
          service: "jobs",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              ...payload,
            },
          }),
          requestSummary: { rpcMethod, toolName, jobId },
        };
      }

      return {
        service: "jobs",
        response: jsonResponse(
          { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: `unknown tool: ${toolName}` } },
          200,
        ),
      };
    }

    return {
      service: "jobs",
      response: jsonResponse(
        { jsonrpc: "2.0", id: rpcId, error: { code: -32601, message: `unknown method: ${rpcMethod}` } },
        200,
      ),
    };
  }

  const ghMatch = /^\/ats\/greenhouse\/v1\/boards\/([^/]+)\/jobs\/?$/.exec(path);
  if (ghMatch && method === "GET") {
    const slug = decodeURIComponent(ghMatch[1]!).toLowerCase();
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "greenhouse" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const includeContent = url.searchParams.get("content") === "true";
    const jobs = matched.map((j, idx) => {
      const parsedNum = Number.parseInt(j.id.replace(/\D+/g, ""), 10);
      const numericId = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 4_000_000 + idx + 1;
      const iso = new Date(j.postedAtMs).toISOString();
      return {
        id: numericId,
        internal_job_id: numericId + 100_000,
        title: j.title,
        location: { name: j.location },
        ...(includeContent ? {
          content: `<p>${j.description}</p>`,
          departments: [{ name: j.team }],
        } : {}),
        absolute_url: j.url,
        updated_at: iso,
        first_published: iso,
        language: "en",
        company_name: j.company,
        data_compliance: [
          {
            type: "gdpr",
            requires_consent: false,
            requires_processing_consent: false,
            requires_retention_consent: false,
            retention_period: null,
            demographic_data_consent_applies: false,
          },
        ],
      };
    });
    return {
      service: "jobs",
      response: jsonResponse({ jobs, meta: { total: jobs.length } }),
      requestSummary: { ats: "greenhouse", slug },
      responseSummary: { count: jobs.length },
    };
  }
  if (ghMatch && method === "POST") {
    const slug = decodeURIComponent(ghMatch[1]!).toLowerCase();
    const body = await parseJsonBody(req);
    const id = ctx.registry.nextId(ctx.state, "job_gh");
    const cityNorm = normalizeCityParam(strField(body, "city", "nyc"));
    const city: SeedCity =
      cityNorm === "sf" || cityNorm === "la" || cityNorm === "chicago" || cityNorm === "miami" ? cityNorm : "nyc";
    const created: SeedJob = {
      id,
      platform: "greenhouse",
      boardSlug: slug,
      company: strField(body, "company", slug),
      title: strField(body, "title", "Software Engineer"),
      team: strField(body, "team", "Engineering"),
      city,
      location: strField(body, "location", city.toUpperCase()),
      remote: body.remote === true,
      compensation: strField(body, "compensation") || undefined,
      description: strField(body, "description", "Open role posted via Greenhouse."),
      url: `${ctx.baseUrl}/ats/greenhouse/v1/boards/${slug}/jobs/${id}`,
      postedAtMs: nowMs,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : ["greenhouse", city],
    };
    l2.jobs.set(id, created);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "job.created", {
      platform: "greenhouse",
      job: created,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, id, job: formatMcpJob(created) }, 201),
      requestSummary: { ats: "greenhouse", op: "create_job", slug },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const leverMatch = /^\/ats\/lever\/v0\/postings\/([^/]+)\/?$/.exec(path);
  if (leverMatch && method === "GET") {
    const slug = decodeURIComponent(leverMatch[1]!).toLowerCase();
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "lever" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const postings = matched.map((j) => ({
      id: j.id,
      text: j.title,
      categories: {
        location: j.location,
        allLocations: [j.location],
        team: j.team,
        commitment: "Full-time",
      },
      country: "US",
      workplaceType: j.remote ? "remote" : "hybrid",
      opening: `<p>${j.description}</p>`,
      openingPlain: j.description,
      description: `<p>${j.description}</p>`,
      descriptionPlain: j.description,
      descriptionBody: `<p>${j.description}</p>`,
      descriptionBodyPlain: j.description,
      additional: "",
      additionalPlain: "",
      lists: [{ text: "Requirements", content: `<li>${j.description}</li>` }],
      hostedUrl: j.url,
      applyUrl: `${j.url}/apply`,
      createdAt: j.postedAtMs,
    }));
    return {
      service: "jobs",
      response: jsonResponse(postings),
      requestSummary: { ats: "lever", slug },
      responseSummary: { count: postings.length },
    };
  }
  if (leverMatch && method === "POST") {
    const slug = decodeURIComponent(leverMatch[1]!).toLowerCase();
    const body = await parseJsonBody(req);
    const id = ctx.registry.nextId(ctx.state, "job_lv");
    const cityNorm = normalizeCityParam(strField(body, "city", "sf"));
    const city: SeedCity =
      cityNorm === "sf" || cityNorm === "la" || cityNorm === "chicago" || cityNorm === "miami" ? cityNorm : "nyc";
    const created: SeedJob = {
      id,
      platform: "lever",
      boardSlug: slug,
      company: strField(body, "company", slug),
      title: strField(body, "title") || strField(body, "text", "Product Engineer"),
      team: strField(body, "team", "Product"),
      city,
      location: strField(body, "location", city.toUpperCase()),
      remote: body.remote === true,
      compensation: strField(body, "compensation") || undefined,
      description: strField(body, "description") || strField(body, "descriptionPlain", "Open role posted via Lever."),
      url: `${ctx.baseUrl}/ats/lever/v0/postings/${slug}/${id}`,
      postedAtMs: nowMs,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : ["lever", city],
    };
    l2.jobs.set(id, created);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "job.created", {
      platform: "lever",
      job: created,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, id, posting: formatMcpJob(created) }, 201),
      requestSummary: { ats: "lever", op: "create_job", slug },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const ashbyMatch = /^\/ats\/ashby\/posting-api\/job-board\/([^/]+)\/?$/.exec(path);
  if (ashbyMatch && method === "GET") {
    const slug = decodeURIComponent(ashbyMatch[1]!).toLowerCase();
    const includeComp = url.searchParams.get("includeCompensation") === "true";
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "ashby" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const jobs = matched.map((j) => ({
      id: j.id,
      title: j.title,
      location: j.location,
      department: j.team,
      team: j.team,
      employmentType: "FullTime",
      workplaceType: j.remote ? "Remote" : "Hybrid",
      isListed: true,
      address: {
        postalAddress: {
          addressLocality: j.location,
          addressCountry: "US",
        },
      },
      secondaryLocations: [
        {
          location: "United States",
          address: { postalAddress: { addressCountry: "US" } },
        },
      ],
      descriptionHtml: `<p>${j.description}</p>`,
      descriptionPlain: j.description,
      jobUrl: j.url,
      applyUrl: `${j.url}/application`,
      publishedAt: new Date(j.postedAtMs).toISOString(),
      isRemote: j.remote,
      ...(includeComp && j.compensation
        ? { compensation: { compensationTierSummary: j.compensation } }
        : {}),
    }));
    return {
      service: "jobs",
      response: jsonResponse({ apiVersion: "1", jobs }),
      requestSummary: { ats: "ashby", slug, includeComp },
      responseSummary: { count: jobs.length },
    };
  }
  if ((ashbyMatch || path === "/ats/ashby/posting-api/jobs") && method === "POST") {
    const slug = ashbyMatch ? decodeURIComponent(ashbyMatch[1]!).toLowerCase() : "default";
    const body = await parseJsonBody(req);
    const boardSlug = strField(body, "boardSlug", slug);
    const id = ctx.registry.nextId(ctx.state, "job_ash");
    const cityNorm = normalizeCityParam(strField(body, "city", "nyc"));
    const city: SeedCity =
      cityNorm === "sf" || cityNorm === "la" || cityNorm === "chicago" || cityNorm === "miami" ? cityNorm : "nyc";
    const created: SeedJob = {
      id,
      platform: "ashby",
      boardSlug,
      company: strField(body, "company", boardSlug),
      title: strField(body, "title", "Staff Engineer"),
      team: strField(body, "department") || strField(body, "team", "Engineering"),
      city,
      location: strField(body, "location", city.toUpperCase()),
      remote: body.isRemote === true || body.remote === true,
      compensation: strField(body, "compensation") || undefined,
      description: strField(body, "description") || strField(body, "descriptionPlain", "Open role posted via Ashby."),
      url: `${ctx.baseUrl}/ats/ashby/posting-api/job-board/${boardSlug}#${id}`,
      postedAtMs: nowMs,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : ["ashby", city],
    };
    l2.jobs.set(id, created);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "job.created", {
      platform: "ashby",
      job: created,
    });
    return {
      service: "jobs",
      response: jsonResponse({ success: true, id, job: formatMcpJob(created) }, 201),
      requestSummary: { ats: "ashby", op: "create_job", boardSlug },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const adzunaMatch = /^\/jobs\/adzuna\/v1\/api\/jobs\/([a-z]{2})\/search\/(\d+)\/?$/i.exec(path);
  if (adzunaMatch && method === "GET") {
    const country = adzunaMatch[1]!.toLowerCase();
    const page = Math.max(1, Number(adzunaMatch[2] ?? "1") || 1);
    const where = url.searchParams.get("where") ?? "";
    const what = url.searchParams.get("what") ?? "";
    const perPage = Math.max(1, Math.min(50, Number(url.searchParams.get("results_per_page") ?? "20") || 20));
    const allMatched = filterJobs(l2.jobs.values(), {
      city: where,
      keywords: what,
      limit: 200,
    });
    const offset = (page - 1) * perPage;
    const matched = allMatched.slice(offset, offset + perPage);
    const results = matched.map((j, idx) => {
      const digits = j.id.replace(/\D+/g, "");
      const adId = digits.length >= 6 ? digits : String(5100000 + offset + idx + 1);
      return {
        id: j.id,
        title: j.title,
        company: { display_name: j.company },
        location: { display_name: j.location, area: [country.toUpperCase(), j.location] },
        category: { tag: "it-jobs", label: "IT Jobs" },
        description: j.description,
        redirect_url: `https://www.adzuna.com/land/ad/${adId}?se=twin_${country}&utm_medium=api&utm_source=thenetwork`,
        created: new Date(j.postedAtMs).toISOString(),
        salary_min: 120_000,
        salary_max: 185_000,
        salary_is_predicted: "0",
      };
    });
    return {
      service: "jobs",
      response: jsonResponse({
        __CLASS__: "Adzuna::API::Response::JobSearchResults",
        count: allMatched.length,
        mean: 152_500,
        results,
      }),
      requestSummary: { provider: "adzuna", country, page, where, what },
      responseSummary: { count: results.length },
    };
  }

  // ── 6. Indeed Search API ────────────────────────────────────────────────
  if (path === "/jobs/indeed/v1/search" && method === "GET") {
    const city = url.searchParams.get("city") ?? url.searchParams.get("l") ?? "";
    const keywords = url.searchParams.get("q") ?? url.searchParams.get("keywords") ?? "";
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? "20") || 20));
    const matched = filterJobs(l2.jobs.values(), { city, keywords, limit }).map(formatMcpJob);
    return {
      service: "jobs",
      response: jsonResponse({ jobs: matched, total: matched.length }),
      requestSummary: { provider: "indeed", city, keywords },
      responseSummary: { count: matched.length },
    };
  }

  // ── 7. Wellfound GraphQL (Jobs & Cofounders) ────────────────────────────
  if (path === "/jobs/wellfound/graphql" && method === "POST") {
    const body = await parseJsonBody(req);
    const query = strField(body, "query", "");
    const variables = (body.variables && typeof body.variables === "object"
      ? (body.variables as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const city = normalizeCityParam(strField(variables, "city", ""));
    const keywords = strField(variables, "keywords", "") || strField(variables, "query", "");

    if (query.toLowerCase().includes("cofounder")) {
      const cofounders = [...l2.cofounders.values()].filter((c) => {
        if (city && c.city !== city) return false;
        if (keywords && !matchesQuery(`${c.name} ${c.role} ${c.domain} ${c.bio} ${c.tags.join(" ")}`, keywords)) {
          return false;
        }
        return true;
      });
      return {
        service: "jobs",
        response: jsonResponse({ data: { cofounders } }),
        requestSummary: { provider: "wellfound", op: "cofounders", city },
        responseSummary: { count: cofounders.length },
      };
    }

    const jobs = filterJobs(l2.jobs.values(), { city, keywords, limit: 25 }).map(formatMcpJob);
    return {
      service: "jobs",
      response: jsonResponse({ data: { jobs } }),
      requestSummary: { provider: "wellfound", op: "jobs", city },
      responseSummary: { count: jobs.length },
    };
  }

  if (path === "/jobs/wellfound/intros" && method === "POST") {
    const body = await parseJsonBody(req);
    const targetId = strField(body, "targetId") || strField(body, "citizenId") || strField(body, "handle");
    const note = strField(body, "note") || strField(body, "message", "Interested in connecting on Wellfound.");
    const introId = ctx.registry.nextId(ctx.state, "wf_intro");
    const citizen = targetId
      ? resolveCitizen(ctx.state, { citizenId: targetId, handle: targetId, email: targetId })
      : undefined;
    if (citizen) {
      onCitizenOutboundTouch(ctx, {
        surface: "job_outreach",
        citizen,
        text: note,
      });
    }
    const action = {
      id: introId,
      listingId: targetId || "wellfound_target",
      site: "wellfound" as const,
      kind: "intro" as const,
      fromName: strField(body, "fromName", "Candidate"),
      fromEmail: strField(body, "fromEmail", "candidate@ntwrk.local"),
      message: note,
      createdAtMs: nowMs,
      status: "sent" as const,
      updatedAtMs: nowMs,
    };
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "intro.requested", {
      provider: "wellfound",
      intro: action,
      ...(citizen ? { citizenId: citizen.citizenId } : {}),
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, id: introId, intro: action }, 201),
      requestSummary: { provider: "wellfound", op: "intro", targetId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 8. TaskRabbit API ───────────────────────────────────────────────────
  if (path === "/exchange/taskrabbit/v1/taskers" && method === "GET") {
    const city = normalizeCityParam(url.searchParams.get("city") ?? "");
    const skill = (url.searchParams.get("skill") ?? url.searchParams.get("q") ?? "").trim();
    const taskers = [...l2.gigs.values()]
      .filter((g) => g.platform === "taskrabbit")
      .filter((g) => (!city || g.city === city))
      .filter((g) => matchesQuery(`${g.title} ${g.summary} ${g.categorySlug} ${g.tags.join(" ")}`, skill))
      .map((g) => ({
        id: g.id,
        title: g.title,
        summary: g.summary,
        slug: g.categorySlug,
        hourlyRateCents: g.rateCents,
        city: g.city,
        neighborhood: g.neighborhood,
        tags: [...g.tags],
      }));
    return {
      service: "jobs",
      response: jsonResponse({ taskers, total: taskers.length }),
      requestSummary: { provider: "taskrabbit", city, skill },
      responseSummary: { count: taskers.length },
    };
  }

  const ghApplyMatch = /^\/ats\/greenhouse\/v1\/boards\/([^/]+)\/jobs\/([^/]+)\/applications\/?$/.exec(path);
  if (ghApplyMatch && method === "POST") {
    const jobId = decodeURIComponent(ghApplyMatch[2]!);
    const body = await parseJsonBody(req);
    const appRec = {
      id: ctx.registry.nextId(ctx.state, "gh_app"),
      jobId,
      platform: "greenhouse",
      candidateName: strField(body, "first_name", "") || strField(body, "name", "Candidate"),
      candidateEmail: strField(body, "email", "candidate@ntwrk.local"),
      note: strField(body, "notes", "") || strField(body, "cover_letter", "Application submitted"),
      status: "applied" as const,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    l2.jobApplications.push(appRec);
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onWorkSubmission({
        platform: "ats",
        targetId: jobId,
        contactIdentifier: strField(body, "recruiterIdentifier") || appRec.candidateEmail || jobId,
        message: appRec.note,
        nowMs,
      });
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "application.submitted", {
      platform: "greenhouse",
      application: appRec,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, id: appRec.id, status: appRec.status, application: appRec }, 201),
      requestSummary: { ats: "greenhouse", op: "apply", jobId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const leverApplyMatch = /^\/ats\/lever\/v0\/postings\/([^/]+)\/([^/]+)\/?$/.exec(path);
  if (leverApplyMatch && method === "POST") {
    const jobId = decodeURIComponent(leverApplyMatch[2]!);
    const body = await parseJsonBody(req);
    const appRec = {
      id: ctx.registry.nextId(ctx.state, "lv_app"),
      jobId,
      platform: "lever",
      candidateName: strField(body, "name", "Candidate"),
      candidateEmail: strField(body, "email", "candidate@ntwrk.local"),
      note: strField(body, "comments", "Application submitted"),
      status: "applied" as const,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    l2.jobApplications.push(appRec);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "application.submitted", {
      platform: "lever",
      application: appRec,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, applicationId: appRec.id, status: appRec.status, application: appRec }, 201),
      requestSummary: { ats: "lever", op: "apply", jobId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/ats/ashby/posting-api/application.submit" && method === "POST") {
    const body = await parseJsonBody(req);
    const jobId = strField(body, "jobPostingId", "") || strField(body, "jobId", "job_ashby_1");
    const appRec = {
      id: ctx.registry.nextId(ctx.state, "ash_app"),
      jobId,
      platform: "ashby",
      candidateName: strField(body, "name", "Candidate"),
      candidateEmail: strField(body, "email", "candidate@ntwrk.local"),
      note: strField(body, "note", "Application submitted"),
      status: "applied" as const,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    l2.jobApplications.push(appRec);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "application.submitted", {
      platform: "ashby",
      application: appRec,
    });
    return {
      service: "jobs",
      response: jsonResponse({ success: true, results: { id: appRec.id, status: appRec.status }, application: appRec }, 201),
      requestSummary: { ats: "ashby", op: "apply", jobId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const atsStageMatch = /^\/ats\/(greenhouse|lever|ashby)\/applications\/([^/]+)\/stage\/?$/.exec(path);
  if (atsStageMatch && (method === "PATCH" || method === "POST")) {
    const platform = atsStageMatch[1]!;
    const appId = decodeURIComponent(atsStageMatch[2]!);
    const rec = l2.jobApplications.find((a) => a.id === appId);
    if (!rec) {
      return { service: "jobs", response: jsonResponse({ ok: false, error: "application_not_found", appId }, 404) };
    }
    const body = await parseJsonBody(req);
    const next = strField(body, "status", "interview");
    if (next === "applied" || next === "screening" || next === "interview" || next === "hired" || next === "rejected") {
      rec.status = next;
      rec.updatedAtMs = nowMs;
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "application.stage_changed", {
      platform,
      application: rec,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, application: rec }, 200),
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/exchange/taskrabbit/v1/tasks" && method === "POST") {
    const body = await parseJsonBody(req);
    const taskerId = strField(body, "taskerId", "") || strField(body, "id", "");
    const action = {
      id: ctx.registry.nextId(ctx.state, "tr_task"),
      listingId: taskerId,
      site: "taskrabbit" as const,
      kind: "booking" as const,
      fromName: strField(body, "requesterName", "Member"),
      fromEmail: strField(body, "requesterEmail", "member@ntwrk.local"),
      message: strField(body, "description", "Task request"),
      createdAtMs: nowMs,
      status: "requested" as const,
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "task.requested", {
      provider: "taskrabbit",
      task: action,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, task: action, status: action.status }, 201),
      requestSummary: { provider: "taskrabbit", taskerId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const trTaskMatch = /^\/exchange\/taskrabbit\/v1\/tasks\/([^/]+)(?:\/(accept|complete|cancel))?\/?$/.exec(path);
  if (trTaskMatch && (method === "PATCH" || method === "POST")) {
    const taskId = decodeURIComponent(trTaskMatch[1]!);
    const verb = trTaskMatch[2];
    const existing = l2.exchangeActions.find((a) => a.id === taskId && a.site === "taskrabbit");
    if (!existing) {
      return { service: "jobs", response: jsonResponse({ ok: false, error: "task_not_found", taskId }, 404) };
    }
    const body = await parseJsonBody(req);
    const next = verb === "accept" ? "accepted" : verb === "complete" ? "completed" : verb === "cancel" ? "cancelled" : strField(body, "status", "accepted");
    if (next === "requested" || next === "accepted" || next === "completed" || next === "cancelled") {
      existing.status = next;
      existing.updatedAtMs = nowMs;
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", `task.${existing.status}`, {
      provider: "taskrabbit",
      task: existing,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, task: existing, status: existing.status }, 200),
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  // ── 9. Thumbtack API ────────────────────────────────────────────────────
  if (/^\/exchange\/thumbtack\/v[12]\/pros\/?$/.test(path) && method === "GET") {
    const city = normalizeCityParam(url.searchParams.get("city") ?? "");
    const category = (url.searchParams.get("category") ?? url.searchParams.get("q") ?? "").trim();
    const pros = [...l2.gigs.values()]
      .filter((g) => g.platform === "thumbtack")
      .filter((g) => (!city || g.city === city))
      .filter((g) =>
        matchesQuery(`${g.businessName ?? ""} ${g.title} ${g.summary} ${g.categorySlug} ${g.tags.join(" ")}`, category),
      )
      .map((g) => ({
        id: g.id,
        businessName: g.businessName ?? g.title,
        title: g.title,
        summary: g.summary,
        categorySlug: g.categorySlug,
        estimateCents: g.rateCents,
        city: g.city,
        neighborhood: g.neighborhood,
        tags: [...g.tags],
      }));
    return {
      service: "jobs",
      response: jsonResponse({ pros, total: pros.length }),
      requestSummary: { provider: "thumbtack", city, category },
      responseSummary: { count: pros.length },
    };
  }

  if (/^\/exchange\/thumbtack\/v[12]\/quotes\/?$/.test(path) && method === "POST") {
    const body = await parseJsonBody(req);
    const proId = strField(body, "proId", "") || strField(body, "id", "");
    const action = {
      id: ctx.registry.nextId(ctx.state, "tt_quote"),
      listingId: proId,
      site: "thumbtack" as const,
      kind: "inquiry" as const,
      fromName: strField(body, "requesterName", "Member"),
      fromEmail: strField(body, "requesterEmail", "member@ntwrk.local"),
      message: strField(body, "projectDetails", "Quote request"),
      createdAtMs: nowMs,
      status: "sent" as const,
      updatedAtMs: nowMs,
    };
    l2.exchangeActions.push(action);
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", "quote.requested", {
      provider: "thumbtack",
      quote: action,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, quote: action, status: action.status }, 201),
      requestSummary: { provider: "thumbtack", proId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  const ttQuoteMatch = /^\/exchange\/thumbtack\/v[12]\/quotes\/([^/]+)(?:\/(accept|complete|cancel))?\/?$/.exec(path);
  if (ttQuoteMatch && (method === "PATCH" || method === "POST")) {
    const quoteId = decodeURIComponent(ttQuoteMatch[1]!);
    const verb = ttQuoteMatch[2];
    const existing = l2.exchangeActions.find((a) => a.id === quoteId && a.site === "thumbtack");
    if (!existing) {
      return { service: "jobs", response: jsonResponse({ ok: false, error: "quote_not_found", quoteId }, 404) };
    }
    const body = await parseJsonBody(req);
    const next = verb === "accept" ? "accepted" : verb === "complete" ? "completed" : verb === "cancel" ? "cancelled" : strField(body, "status", "accepted");
    if (next === "sent" || next === "accepted" || next === "completed" || next === "cancelled") {
      existing.status = next;
      existing.updatedAtMs = nowMs;
    }
    const replyText = strField(body, "replyText", "");
    if (replyText) existing.replyText = replyText;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "jobs", `quote.${existing.status}`, {
      provider: "thumbtack",
      quote: existing,
    });
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, quote: existing, status: existing.status }, 200),
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (path === "/jobs/hn/api/v1/comments" && method === "POST") {
    const body = await parseJsonBody(req);
    const objectID = String(44_000_000 + l2.hnComments.size);
    const cityNorm = normalizeCityParam(strField(body, "city", "nyc"));
    const city = (cityNorm === "sf" || cityNorm === "la" || cityNorm === "chicago" || cityNorm === "miami" ? cityNorm : "nyc");
    const threadKind = strField(body, "threadKind", "hiring") === "seeking" ? "seeking" : "hiring";
    const comment = {
      objectID,
      storyId: threadKind === "seeking" ? 43001001 : 43001000,
      storyTitle: threadKind === "seeking" ? "Ask HN: Who wants to be hired?" : "Ask HN: Who is hiring?",
      threadKind: threadKind as "hiring" | "seeking",
      city: city as "nyc" | "sf" | "la" | "chicago" | "miami",
      author: strField(body, "author", "hn_member"),
      title: strField(body, "title", "HN Thread Comment"),
      commentText: strField(body, "comment_text", "") || strField(body, "text", "Looking to connect."),
      url: `https://news.ycombinator.com/item?id=${objectID}`,
      points: 1,
      createdAtMs: nowMs,
    };
    l2.hnComments.set(objectID, comment);
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, comment }, 201),
      requestSummary: { provider: "hn_algolia", op: "post_comment", objectID },
    };
  }

  if (
    (path === "/jobs/hn/api/v1/search_by_date" || path === "/jobs/hn/api/v1/search") &&
    method === "GET"
  ) {
    const payload = buildHnAlgoliaSearchPayload(ctx, url, 10);
    return {
      service: "jobs",
      response: jsonResponse(payload),
      requestSummary: { provider: "hn_algolia", query: payload.query },
      responseSummary: { count: payload.hits.length },
    };
  }

  return null;
}

function matchesHnNumericFilters(item: { createdAtMs: number; points: number }, rawFilters: string): boolean {
  if (!rawFilters.trim()) return true;
  const clauses = rawFilters.split(",").map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    const m = /^(created_at_i|points)\s*(>=|<=|>|<|=)\s*(\d+(?:\.\d+)?)$/.exec(clause);
    if (!m) continue;
    const field = m[1]!;
    const op = m[2]!;
    const target = Number(m[3]!);
    const val = field === "created_at_i" ? Math.floor(item.createdAtMs / 1000) : item.points;
    if (op === ">" && !(val > target)) return false;
    if (op === ">=" && !(val >= target)) return false;
    if (op === "<" && !(val < target)) return false;
    if (op === "<=" && !(val <= target)) return false;
    if (op === "=" && !(val === target)) return false;
  }
  return true;
}

export function buildHnAlgoliaSearchPayload(
  ctx: ServiceContext,
  url: URL,
  defaultLimit = 10,
): {
  hits: Array<Record<string, unknown>>;
  nbHits: number;
  page: number;
  nbPages: number;
  hitsPerPage: number;
  exhaustiveNbHits: boolean;
  exhaustiveTypo: boolean;
  exhaustive: { nbHits: boolean; typo: boolean };
  query: string;
  params: string;
  processingTimeMS: number;
  serverTimeMS: number;
  processingTimingsMS: Record<string, unknown>;
} {
  const l2 = getLayer2State(ctx.state);
  const query = (url.searchParams.get("query") ?? "").trim();
  const tagsParam = (url.searchParams.get("tags") ?? "").trim().toLowerCase();
  const numericFilters = (url.searchParams.get("numericFilters") ?? "").trim();
  const hitsPerPage = Math.max(
    1,
    Math.min(50, Number(url.searchParams.get("hitsPerPage") ?? url.searchParams.get("limit") ?? defaultLimit) || defaultLimit),
  );
  const page = Math.max(0, Math.floor(Number(url.searchParams.get("page") ?? "0") || 0));
  const qLower = query.toLowerCase();
  const isByDate = url.pathname.includes("search_by_date");

  const allComments = [...l2.hnComments.values()];

  // Check if tags explicitly requests stories (e.g. tags=story or tags=(story,ask_hn)) without comment
  const wantsStoryOnly =
    tagsParam.length > 0 &&
    tagsParam.includes("story") &&
    !tagsParam.includes("comment") &&
    !/story_\d+/.test(tagsParam);

  const popularStory = !tagsParam && !isByDate && allComments.some(c => c.storyTitle.toLowerCase().includes(qLower));
  if (wantsStoryOnly || popularStory) {
    const storiesById = new Map<
      number,
      { storyId: number; storyTitle: string; threadKind: "hiring" | "seeking"; createdAtMs: number; points: number; children: number[] }
    >();
    for (const c of allComments) {
      const prev = storiesById.get(c.storyId);
      if (!prev) {
        storiesById.set(c.storyId, {
          storyId: c.storyId,
          storyTitle: c.storyTitle,
          threadKind: c.threadKind,
          createdAtMs: c.createdAtMs,
          points: Math.max(100, c.points * 10),
          children: [Number(c.objectID)],
        });
      } else {
        prev.children.push(Number(c.objectID));
        if (c.createdAtMs > prev.createdAtMs) prev.createdAtMs = c.createdAtMs;
      }
    }
    let stories = [...storiesById.values()].filter((s) => matchesHnNumericFilters(s, numericFilters));
    if (qLower) {
      const qTokens = qLower
        .split(/[\s,]+/)
        .filter((t) => t.length >= 2 && t !== "or" && t !== "and");
      const filteredStories = stories.filter((s) =>
        qTokens.length === 0 ? true : qTokens.some((tok) => s.storyTitle.toLowerCase().includes(tok)),
      );
      if (filteredStories.length > 0) stories = filteredStories;
    }
    stories.sort((a, b) => (isByDate ? b.createdAtMs - a.createdAtMs : b.points - a.points));
    const total = stories.length;
    const slice = stories.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
    const hits = slice.map((s) => {
      const iso = new Date(s.createdAtMs).toISOString();
      const link = `https://news.ycombinator.com/item?id=${s.storyId}`;
      const matchedWords = qLower.split(/\s+/).filter(word => word && s.storyTitle.toLowerCase().includes(word));
      return {
        objectID: String(s.storyId),
        story_id: s.storyId,
        title: s.storyTitle,
        author: "whoishiring",
        url: link,
        points: s.points,
        num_comments: s.children.length,
        children: s.children,
        created_at_i: Math.floor(s.createdAtMs / 1000),
        created_at: iso,
        updated_at: iso,
        _tags: ["story", "ask_hn", "author_whoishiring", `story_${s.storyId}`],
        _highlightResult: {
          title: { value: s.storyTitle, matchLevel: matchedWords.length ? "full" : "none", matchedWords, fullyHighlighted: false },
          url: { value: link, matchLevel: "none", matchedWords: [] },
          author: { value: "whoishiring", matchLevel: "none", matchedWords: [] },
        },
      };
    });
    return {
      hits,
      nbHits: total,
      page,
      nbPages: Math.max(1, Math.ceil(total / hitsPerPage)),
      hitsPerPage,
      exhaustiveNbHits: true,
      exhaustiveTypo: true,
      exhaustive: { nbHits: true, typo: true },
      query,
      params: url.search.replace(/^\?/, ""),
      processingTimeMS: 1,
      serverTimeMS: 1,
      processingTimingsMS: { _request: { roundTrip: 1 }, fetch: { query: 1, scanning: 0, total: 1 }, total: 1 },
    };
  }

  const storyTagMatch = /story_(\d+)/.exec(tagsParam);
  const filterStoryId = storyTagMatch ? Number(storyTagMatch[1]) : null;
  const wantsSeeking = qLower.includes("wants to be hired") || qLower.includes("seeking");
  const wantsHiring = qLower.includes("who is hiring") || qLower.includes("hiring");
  const tokens = qLower
    .replace(/who(?:'s| is)? hiring|who wants to be hired/g, " ")
    .split(/[\s,]+/)
    .filter((t) => t.length >= 2 && t !== "or");

  let pool = allComments.filter((c) => matchesHnNumericFilters(c, numericFilters));
  if (filterStoryId !== null) {
    pool = pool.filter((c) => c.storyId === filterStoryId);
  } else if (wantsSeeking) {
    pool = pool.filter((c) => c.threadKind === "seeking");
  } else if (wantsHiring) {
    pool = pool.filter((c) => c.threadKind === "hiring");
  }
  const matched = pool.filter((c) => {
    if (tokens.length === 0) return true;
    const hay = `${c.city} ${c.title} ${c.commentText} ${c.storyTitle} ${c.author}`.toLowerCase();
    return tokens.some((t) => hay.includes(t));
  });
  const chosenPool = matched.length > 0 ? matched : pool;
  chosenPool.sort((a, b) => (isByDate ? b.createdAtMs - a.createdAtMs : b.points - a.points));
  const total = chosenPool.length;
  const chosen = chosenPool.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
  const hits = chosen.map((c) => {
    const iso = new Date(c.createdAtMs).toISOString();
    return {
      objectID: c.objectID,
      story_id: c.storyId,
      story_title: c.storyTitle,
      title: c.title,
      author: c.author,
      comment_text: c.commentText,
      url: c.url,
      points: c.points,
      num_comments: 1,
      children: [c.storyId],
      created_at_i: Math.floor(c.createdAtMs / 1000),
      created_at: iso,
      updated_at: iso,
      _tags: ["comment", `author_${c.author}`, `story_${c.storyId}`],
      _highlightResult: {
        author: { value: c.author, matchLevel: "none", matchedWords: [] },
        title: { value: c.title, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
        story_text: { value: c.commentText, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
        url: { value: c.url, matchLevel: "none", matchedWords: [] },
      },
    };
  });
  return {
    hits,
    nbHits: total,
    page,
    nbPages: Math.max(1, Math.ceil(total / hitsPerPage)),
    hitsPerPage,
    exhaustiveNbHits: true,
    exhaustiveTypo: true,
    exhaustive: { nbHits: true, typo: true },
    query,
    params: url.search.replace(/^\?/, ""),
    processingTimeMS: 1,
    serverTimeMS: 1,
    processingTimingsMS: { _request: { roundTrip: 1 }, fetch: { query: 1, scanning: 0, total: 1 }, total: 1 },
  };
}
