import {
  jsonResponse,
  numField,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import { getLayer2State, type SeedJob } from "../seeds/index.ts";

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
  return {
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    city: job.city,
    remote: job.remote,
    team: job.team,
    platform: job.platform,
    boardSlug: job.boardSlug,
    compensation: job.compensation ?? null,
    summary: job.description,
    description: job.description,
    url: job.url,
    postedAt: new Date(job.postedAtMs).toISOString(),
    tags: [...job.tags],
  };
}

const MCP_TOOLS = [
  {
    name: "search_jobs",
    description: "Search jobs across Greenhouse, Lever, Ashby, Indeed, Adzuna, Wellfound, and HN boards.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string" },
        keywords: { type: "string" },
        remote: { type: "boolean" },
        excludedEmployers: { type: "array", items: { type: "string" } },
        systems: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "get_job",
    description: "Fetch full details for a specific job posting by ID.",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: { jobId: { type: "string" } },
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

  // ── 1. Agentic Jobs MCP Server (JSON-RPC 2.0) ───────────────────────────
  if (path === "/mcp/jobs" && method === "POST") {
    const body = await parseJsonBody(req);
    const rpcId = body.id ?? 1;
    const rpcMethod = strField(body, "method", "");
    const params = (body.params && typeof body.params === "object"
      ? (body.params as Record<string, unknown>)
      : {}) as Record<string, unknown>;

    if (rpcMethod === "initialize") {
      return {
        service: "jobs",
        response: jsonResponse({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "thenetwork-jobs-mcp-twin", version: "1.0.0" },
            capabilities: { tools: {} },
          },
        }),
        requestSummary: { rpcMethod },
      };
    }

    if (rpcMethod === "tools/list") {
      return {
        service: "jobs",
        response: jsonResponse({
          jsonrpc: "2.0",
          id: rpcId,
          result: { tools: MCP_TOOLS },
        }),
        requestSummary: { rpcMethod },
      };
    }

    if (rpcMethod === "tools/call") {
      const toolName = strField(params, "name", "");
      const args = (params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {}) as Record<string, unknown>;

      if (toolName === "search_jobs") {
        const city = strField(args, "city", "");
        const keywords = strField(args, "keywords", "") || strField(args, "query", "");
        const remote = typeof args.remote === "boolean" ? args.remote : undefined;
        const excludedEmployers = Array.isArray(args.excludedEmployers)
          ? args.excludedEmployers.map((x) => String(x))
          : [];
        const systems = Array.isArray(args.systems) ? args.systems.map((x) => String(x)) : [];
        const limit = numField(args, "limit", 20);
        const matched = filterJobs(l2.jobs.values(), {
          city,
          keywords,
          remote,
          excludedEmployers,
          systems,
          limit: Math.max(1, Math.min(50, limit)),
        }).map(formatMcpJob);

        const payload = { jobs: matched, total: matched.length };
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
          requestSummary: { rpcMethod, toolName, city, keywords },
          responseSummary: { count: matched.length },
        };
      }

      if (toolName === "get_job") {
        const jobId = strField(args, "jobId", "");
        const job = l2.jobs.get(jobId);
        if (!job) {
          return {
            service: "jobs",
            response: jsonResponse(
              { jsonrpc: "2.0", id: rpcId, error: { code: -32602, message: `job not found: ${jobId}` } },
              200,
            ),
            requestSummary: { rpcMethod, toolName, jobId },
          };
        }
        const formatted = formatMcpJob(job);
        return {
          service: "jobs",
          response: jsonResponse({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [{ type: "text", text: JSON.stringify({ job: formatted }) }],
              job: formatted,
            },
          }),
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

  // ── 2. Greenhouse Job Board API ─────────────────────────────────────────
  const ghMatch = /^\/ats\/greenhouse\/v1\/boards\/([^/]+)\/jobs\/?$/.exec(path);
  if (ghMatch && method === "GET") {
    const slug = decodeURIComponent(ghMatch[1]!).toLowerCase();
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "greenhouse" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const jobs = matched.map((j) => ({
      id: j.id,
      title: j.title,
      location: { name: j.location },
      content: `<p>${j.description}</p>`,
      absolute_url: j.url,
      updated_at: new Date(j.postedAtMs).toISOString(),
      departments: [{ name: j.team }],
      company: j.company,
    }));
    return {
      service: "jobs",
      response: jsonResponse({ jobs, meta: { total: jobs.length } }),
      requestSummary: { ats: "greenhouse", slug },
      responseSummary: { count: jobs.length },
    };
  }

  // ── 3. Lever Postings API ───────────────────────────────────────────────
  const leverMatch = /^\/ats\/lever\/v0\/postings\/([^/]+)\/?$/.exec(path);
  if (leverMatch && method === "GET") {
    const slug = decodeURIComponent(leverMatch[1]!).toLowerCase();
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "lever" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const postings = matched.map((j) => ({
      id: j.id,
      text: j.title,
      categories: { location: j.location, team: j.team, commitment: "Full-time" },
      descriptionPlain: j.description,
      hostedUrl: j.url,
      createdAt: j.postedAtMs,
    }));
    return {
      service: "jobs",
      response: jsonResponse(postings),
      requestSummary: { ats: "lever", slug },
      responseSummary: { count: postings.length },
    };
  }

  // ── 4. Ashby Job Board API ──────────────────────────────────────────────
  const ashbyMatch = /^\/ats\/ashby\/posting-api\/job-board\/([^/]+)\/?$/.exec(path);
  if (ashbyMatch && method === "GET") {
    const slug = decodeURIComponent(ashbyMatch[1]!).toLowerCase();
    const includeComp = url.searchParams.get("includeCompensation") !== "false";
    const matched = [...l2.jobs.values()].filter(
      (j) => j.platform === "ashby" && (j.boardSlug.toLowerCase() === slug || slug === "all"),
    );
    const jobs = matched.map((j) => ({
      id: j.id,
      title: j.title,
      location: j.location,
      department: j.team,
      descriptionPlain: j.description,
      jobUrl: j.url,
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

  const adzunaMatch = /^\/jobs\/adzuna\/v1\/api\/jobs\/([a-z]{2})\/search\/(\d+)\/?$/i.exec(path);
  if (adzunaMatch && method === "GET") {
    const country = adzunaMatch[1]!.toLowerCase();
    const where = url.searchParams.get("where") ?? "";
    const what = url.searchParams.get("what") ?? "";
    const perPage = Math.max(1, Math.min(50, Number(url.searchParams.get("results_per_page") ?? "20") || 20));
    const matched = filterJobs(l2.jobs.values(), {
      city: where,
      keywords: what,
      limit: perPage,
    });
    const results = matched.map((j) => ({
      id: j.id,
      title: j.title,
      company: { display_name: j.company },
      location: { display_name: j.location },
      description: j.description,
      redirect_url: j.url,
      created: new Date(j.postedAtMs).toISOString(),
    }));
    return {
      service: "jobs",
      response: jsonResponse({ count: results.length, results }),
      requestSummary: { provider: "adzuna", country, where, what },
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
    };
    l2.exchangeActions.push(action);
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, task: action, status: "requested" }, 201),
      requestSummary: { provider: "taskrabbit", taskerId },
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
    };
    l2.exchangeActions.push(action);
    return {
      service: "jobs",
      response: jsonResponse({ ok: true, quote: action, status: "sent" }, 201),
      requestSummary: { provider: "thumbtack", proId },
    };
  }

  if (
    (path === "/jobs/hn/api/v1/search_by_date" || path === "/jobs/hn/api/v1/search") &&
    method === "GET"
  ) {
    const query = url.searchParams.get("query") ?? "NYC";
    const hitsPerPage = Math.max(1, Math.min(50, Number(url.searchParams.get("hitsPerPage") ?? "10") || 10));
    const createdAtI = Math.floor(nowMs / 1000) - 86_400;
    const matched = filterJobs(l2.jobs.values(), { keywords: query, limit: hitsPerPage });
    const hits =
      matched.length > 0
        ? matched.map((j, idx) => ({
            objectID: String(43001900 + idx),
            created_at_i: createdAtI - idx * 3600,
            created_at: new Date((createdAtI - idx * 3600) * 1000).toISOString(),
            author: `hn_hiring_${idx + 1}`,
            story_title: "Ask HN: Who is hiring?",
            comment_text: `${j.company} | ${j.title} | ${j.location} | ${j.description}`,
          }))
        : [
            {
              objectID: "43001988",
              created_at_i: createdAtI,
              created_at: new Date(createdAtI * 1000).toISOString(),
              author: "hn_hiring_1",
              story_title: "Ask HN: Who is hiring?",
              comment_text: `Meridian Labs | Staff Systems Engineer | ${query} | Building distributed TypeScript and Postgres systems.`,
            },
          ];
    return {
      service: "jobs",
      response: jsonResponse({ hits, nbHits: hits.length, page: 0, nbPages: 1 }),
      requestSummary: { provider: "hn_algolia", query },
      responseSummary: { count: hits.length },
    };
  }

  return null;
}
