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
  type SeedUpworkJob,
  type SeedUpworkProposal,
} from "../seeds/index.ts";

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  if (s === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
  if (s === "sf" || s.includes("san francisco") || s.includes("bay area")) return "sf";
  if (s === "la" || s.includes("los angeles")) return "la";
  if (s === "chicago" || s === "chi") return "chicago";
  if (s === "miami" || s === "mia") return "miami";
  return "";
}

function matchesQuery(haystack: string, query: string): boolean {
  const tokens = query.toLowerCase().split(/[\s,]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
  if (tokens.length === 0) return true;
  const hay = haystack.toLowerCase();
  return tokens.some((t) => hay.includes(t));
}

export async function handleUpworkRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/exchange/upwork")) return null;

  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const sub = path.slice("/exchange/upwork".length) || "/";

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "upwork", `${method}:${sub}`, path, nowMs, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rl.result.allowed) {
    return {
      service: "upwork",
      response: jsonResponse({ ok: false, error: "rate_limit_exceeded" }, 429, {
        "retry-after": String(rl.result.retryAfterSec),
      }),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  if ((sub === "/graphql" || sub.startsWith("/graphql/")) && method === "POST") {
    const body = await parseJsonBody(req);
    const queryStr = strField(body, "query", "");
    const variables = (body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
      ? (body.variables as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const filterObj = (variables.filter && typeof variables.filter === "object" && !Array.isArray(variables.filter)
      ? (variables.filter as Record<string, unknown>)
      : variables.marketPlaceJobFilter && typeof variables.marketPlaceJobFilter === "object" && !Array.isArray(variables.marketPlaceJobFilter)
        ? (variables.marketPlaceJobFilter as Record<string, unknown>)
        : {}) as Record<string, unknown>;
    const paginationObj = (filterObj.pagination_eq && typeof filterObj.pagination_eq === "object"
      ? (filterObj.pagination_eq as Record<string, unknown>)
      : variables.pagination && typeof variables.pagination === "object"
        ? (variables.pagination as Record<string, unknown>)
        : {}) as Record<string, unknown>;
    const city = normalizeCity(
      strField(filterObj, "city", "") || strField(variables, "city", ""),
    );
    const q = (
      strField(filterObj, "searchExpression_eq", "") ||
      strField(filterObj, "query", "") ||
      strField(variables, "query", "") ||
      strField(variables, "q", "") ||
      strField(variables, "searchExpression", "")
    ).trim();
    const limit = Math.max(
      1,
      Math.min(50, numField(paginationObj, "first", 0) || numField(variables, "first", 0) || numField(variables, "limit", 20)),
    );

    const openJobs = [...l2.upworkJobs.values()].filter((j) => j.status === "open");
    const byCity = openJobs.filter((j) => !city || j.city === city || j.remote);
    const matched = byCity.filter((j) => matchesQuery(`${j.title} ${j.description} ${j.category} ${j.skills.join(" ")}`, q));
    const chosen = matched.slice(0, limit);

    const edges = chosen.map((j) => {
      const amountDollars = Number((j.budgetCents / 100).toFixed(2));
      return {
        node: {
          id: j.id,
          ciphertext: `~01${j.id.replace(/[^a-z0-9]/gi, "").padEnd(16, "0").slice(0, 16)}`,
          title: j.title,
          description: j.description,
          createdDateTime: new Date(j.postedAtMs).toISOString(),
          category: j.category,
          amount: j.budgetType === "fixed" ? { rawValue: String(amountDollars), currency: "USD" } : null,
          hourlyBudgetMin: j.budgetType === "hourly" ? { rawValue: String(amountDollars), currency: "USD" } : null,
          hourlyBudgetMax: j.budgetType === "hourly" ? { rawValue: String(Math.round(amountDollars * 1.25)), currency: "USD" } : null,
          skills: j.skills.map((name) => ({ name })),
          client: { companyName: j.clientName },
          location: { city: j.city },
          url: j.url,
        },
      };
    });

    const connection = { totalCount: matched.length, edges };
    const usesSearchAlias = queryStr.includes("marketplaceJobPostingsSearch");
    return {
      service: "upwork",
      response: jsonResponse({
        data: usesSearchAlias
          ? { marketplaceJobPostingsSearch: connection, marketplaceJobPostings: connection }
          : { marketplaceJobPostings: connection, marketplaceJobPostingsSearch: connection },
      }),
      requestSummary: { op: usesSearchAlias ? "marketplaceJobPostingsSearch" : "marketplaceJobPostings", city, q },
      responseSummary: { count: edges.length },
    };
  }

  if ((sub === "/jobs" || sub === "/v1/jobs" || sub === "/api/v1/jobs" || sub === "/") && method === "GET") {
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("skills") ?? "").trim();
    const category = (url.searchParams.get("category") ?? "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? "20") || 20));
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);

    const matched = [...l2.upworkJobs.values()]
      .filter((j) => j.status === "open")
      .filter((j) => (!city || j.city === city || j.remote))
      .filter((j) => (!category || j.category.toLowerCase() === category))
      .filter((j) => matchesQuery(`${j.title} ${j.description} ${j.category} ${j.skills.join(" ")}`, q));
    const jobs = matched
      .slice((page - 1) * limit, page * limit)
      .map((j) => ({ ...j, summary: j.description }));

    return {
      service: "upwork",
      response: jsonResponse({ platform: "upwork", jobs, total: matched.length, page }),
      requestSummary: { op: "list_jobs", city, q },
      responseSummary: { count: jobs.length },
    };
  }

  if ((sub === "/jobs" || sub === "/v1/jobs" || sub === "/api/v1/jobs") && method === "POST") {
    const body = await parseJsonBody(req);
    const city = normalizeCity(strField(body, "city", "nyc")) || "nyc";
    const id = ctx.registry.nextId(ctx.state, `upw_${city}`);
    const job: SeedUpworkJob = {
      id,
      city,
      title: strField(body, "title", "Freelance Project"),
      description: strField(body, "description", "Remote or local freelance milestone gig."),
      category: strField(body, "category", "web_development"),
      budgetType: strField(body, "budgetType", "fixed") === "hourly" ? "hourly" : "fixed",
      budgetCents: Math.max(5_000, numField(body, "budgetCents", 50_000)),
      clientName: strField(body, "clientName", "Local Client"),
      skills: Array.isArray(body.skills) ? body.skills.map(String) : ["typescript"],
      remote: body.remote !== false,
      url: `https://www.upwork.com/jobs/${id}`,
      postedAtMs: nowMs,
      status: "open",
    };
    l2.upworkJobs.set(id, job);
    return {
      service: "upwork",
      response: jsonResponse({ ok: true, job }, 201),
      requestSummary: { op: "create_job", city, id },
    };
  }

  if ((sub === "/proposals" || sub === "/v1/proposals" || sub === "/api/v1/proposals") && method === "POST") {
    const body = await parseJsonBody(req);
    const jobId = strField(body, "jobId") || strField(body, "job_id");
    const job = l2.upworkJobs.get(jobId);
    if (!job) {
      return {
        service: "upwork",
        response: jsonResponse({ ok: false, error: "job_not_found", jobId }, 404),
      };
    }
    if (job.status !== "open") {
      return {
        service: "upwork",
        response: jsonResponse(
          { ok: false, error: "job_not_open", jobId, status: job.status },
          409,
        ),
      };
    }
    const proposal: SeedUpworkProposal = {
      id: ctx.registry.nextId(ctx.state, "upw_prop"),
      jobId: job.id,
      freelancerName: strField(body, "freelancerName", "Network Freelancer"),
      freelancerEmail: strField(body, "freelancerEmail", "freelancer@ntwrk.local"),
      coverLetter: strField(body, "coverLetter", "Interested in delivering this milestone."),
      bidCents: Math.max(1_000, numField(body, "bidCents", job.budgetCents)),
      status: "submitted",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    l2.upworkProposals.set(proposal.id, proposal);
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onWorkSubmission({
        platform: "upwork",
        targetId: job.id,
        contactIdentifier: strField(body, "contactIdentifier") || job.id,
        message: proposal.coverLetter,
        nowMs,
      });
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "upwork", "proposal.submitted", {
      type: "proposal.submitted",
      proposal,
      jobId: job.id,
    });
    return {
      service: "upwork",
      response: jsonResponse({ ok: true, proposal }, 201),
      requestSummary: { op: "submit_proposal", jobId: job.id },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if ((sub === "/proposals" || sub === "/v1/proposals" || sub === "/api/v1/proposals") && method === "GET") {
    const jobId = (url.searchParams.get("jobId") ?? "").trim();
    const proposals = [...l2.upworkProposals.values()].filter((p) => !jobId || p.jobId === jobId);
    return {
      service: "upwork",
      response: jsonResponse({ proposals, total: proposals.length }),
    };
  }

  const propActionMatch = /^\/(?:(?:api\/)?v1\/)?proposals\/([^/]+)\/(award|milestone|withdraw)$/.exec(sub);
  if (propActionMatch && method === "POST") {
    const proposalId = decodeURIComponent(propActionMatch[1]!);
    const verb = propActionMatch[2]!;
    const proposal = l2.upworkProposals.get(proposalId);
    if (!proposal) {
      return {
        service: "upwork",
        response: jsonResponse({ ok: false, error: "proposal_not_found", proposalId }, 404),
      };
    }
    const job = l2.upworkJobs.get(proposal.jobId);
    const openProposal = proposal.status === "submitted" || proposal.status === "shortlisted";
    const allowed =
      verb === "milestone" ? proposal.status === "awarded" : openProposal;
    if (!allowed) {
      return {
        service: "upwork",
        response: jsonResponse(
          {
            ok: false,
            error: "invalid_proposal_transition",
            proposalId,
            status: proposal.status,
            verb,
          },
          409,
        ),
      };
    }
    if (verb === "award" && job && job.status !== "open") {
      return {
        service: "upwork",
        response: jsonResponse(
          { ok: false, error: "job_not_open", jobId: job.id, status: job.status },
          409,
        ),
      };
    }
    let eventType = "proposal.updated";
    if (verb === "award") {
      proposal.status = "awarded";
      if (job) job.status = "awarded";
      eventType = "contract.awarded";
    } else if (verb === "milestone") {
      proposal.status = "milestone_paid";
      if (job) job.status = "completed";
      eventType = "contract.milestone_paid";
    } else {
      proposal.status = "withdrawn";
      eventType = "proposal.withdrawn";
    }
    proposal.updatedAtMs = nowMs;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "upwork", eventType, {
      type: eventType,
      proposal,
      jobId: proposal.jobId,
      amountCents: proposal.bidCents,
    });
    return {
      service: "upwork",
      response: jsonResponse({ ok: true, proposal, event: eventType }, 200),
      requestSummary: { op: verb, proposalId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  return {
    service: "upwork",
    response: jsonResponse({ ok: false, error: `Unhandled upwork route ${method} ${path}` }, 404),
  };
}
