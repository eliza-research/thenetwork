import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import {
  getLayer2State,
  type SeedCity,
  type SeedYcIntro,
} from "../seeds/index.ts";

function normalizeCity(raw: string): SeedCity | "" {
  const s = raw.trim().toLowerCase();
  // Accept the "City, ST" location spelling the seed jobs themselves carry
  // (e.g. "Chicago, IL", "NYC, NY"), not only bare codes/names; an
  // unrecognized city silently disables the filter and returns every city.
  const code = /^(nyc|sf|la|chi|mia)(?:\s*,.*)?$/.exec(s)?.[1];
  if (code === "nyc" || s.includes("new york") || s.includes("brooklyn") || s.includes("manhattan")) return "nyc";
  if (code === "sf" || s.includes("san francisco") || s.includes("bay area")) return "sf";
  if (code === "la" || s.includes("los angeles")) return "la";
  if (code === "chi" || s.includes("chicago")) return "chicago";
  if (code === "mia" || s.includes("miami")) return "miami";
  return "";
}

function matchesQuery(haystack: string, query: string): boolean {
  const tokens = query.toLowerCase().split(/[\s,]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
  if (tokens.length === 0) return true;
  const hay = haystack.toLowerCase();
  return tokens.some((t) => hay.includes(t));
}

export async function handleYcRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/jobs/yc")) return null;

  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const sub = path.slice("/jobs/yc".length) || "/";

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "yc", `${method}:${sub}`, path, nowMs, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rl.result.allowed) {
    return {
      service: "yc",
      response: jsonResponse({ ok: false, error: "rate_limit_exceeded" }, 429, {
        "retry-after": String(rl.result.retryAfterSec),
      }),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  if ((sub === "/jobs" || sub === "/v1/jobs" || sub === "/") && method === "GET") {
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("role") ?? "").trim();
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? "20") || 20));
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);

    const matched = [...l2.ycJobs.values()]
      .filter((j) => (!city || j.city === city || j.remote))
      .filter((j) => matchesQuery(`${j.company} ${j.title} ${j.description} ${j.skills.join(" ")}`, q));
    const jobs = matched.slice((page - 1) * limit, page * limit);

    return {
      service: "yc",
      response: jsonResponse({ platform: "ycombinator", jobs, total: matched.length, page }),
      requestSummary: { op: "list_jobs", city, q },
      responseSummary: { count: jobs.length },
    };
  }

  if ((sub === "/cofounders" || sub === "/v1/cofounders") && method === "GET") {
    const city = normalizeCity(url.searchParams.get("city") ?? "");
    const role = (url.searchParams.get("role") ?? "").trim().toLowerCase();
    const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? "20") || 20));
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);

    const matched = [...l2.ycCofounders.values()]
      .filter((c) => (!city || c.city === city))
      .filter((c) => (!role || c.role === role || c.lookingFor === role))
      .filter((c) => matchesQuery(`${c.name} ${c.domain} ${c.bio} ${c.skills.join(" ")}`, q));
    const cofounders = matched
      .slice((page - 1) * limit, page * limit)
      .map((c) => ({
        ...c,
        title: `${c.role} co-founder (${c.domain})`,
        headline: `${c.name} — ${c.role} seeking ${c.lookingFor}`,
        summary: c.bio,
        location: c.city,
      }));

    return {
      service: "yc",
      response: jsonResponse({ platform: "ycombinator", cofounders, total: matched.length, page }),
      requestSummary: { op: "list_cofounders", city, role, q },
      responseSummary: { count: cofounders.length },
    };
  }

  if ((sub === "/intros" || sub === "/v1/intros") && method === "POST") {
    const body = await parseJsonBody(req);
    const targetKind = strField(body, "targetKind", "cofounder") === "job" ? "job" : "cofounder";
    const targetId = strField(body, "targetId") || strField(body, "id");
    const exists = targetKind === "job" ? l2.ycJobs.has(targetId) : l2.ycCofounders.has(targetId);
    if (!exists) {
      return {
        service: "yc",
        response: jsonResponse({ ok: false, error: "target_not_found", targetKind, targetId }, 404),
      };
    }
    const intro: SeedYcIntro = {
      id: ctx.registry.nextId(ctx.state, "yc_intro"),
      targetKind,
      targetId,
      senderName: strField(body, "senderName", "Network Founder"),
      senderEmail: strField(body, "senderEmail", "founder@ntwrk.local"),
      note: strField(body, "note", "Would love to connect about building together."),
      status: "requested",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    l2.ycIntros.set(intro.id, intro);
    if (ctx.state.livingWorld.isEnabled()) {
      ctx.state.livingWorld.onWorkSubmission({
        platform: "yc",
        targetId,
        contactIdentifier: strField(body, "contactIdentifier") || targetId,
        message: intro.note,
        nowMs,
      });
    }
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "yc", "intro.requested", {
      type: "intro.requested",
      intro,
    });
    return {
      service: "yc",
      response: jsonResponse({ ok: true, intro }, 201),
      requestSummary: { op: "request_intro", targetKind, targetId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if ((sub === "/intros" || sub === "/v1/intros") && method === "GET") {
    const intros = [...l2.ycIntros.values()];
    return {
      service: "yc",
      response: jsonResponse({ intros, total: intros.length }),
    };
  }

  const introActionMatch = /^\/(?:v1\/)?intros\/([^/]+)\/(accept|decline)$/.exec(sub);
  if (introActionMatch && method === "POST") {
    const introId = decodeURIComponent(introActionMatch[1]!);
    const verb = introActionMatch[2]!;
    const intro = l2.ycIntros.get(introId);
    if (!intro) {
      return {
        service: "yc",
        response: jsonResponse({ ok: false, error: "intro_not_found", introId }, 404),
      };
    }
    // Accepted/declined are terminal: a second action must not flip the
    // outcome or re-fire the webhook, like the LinkedIn invitation twin
    // refuses a non-pending invitation with 409.
    if (intro.status !== "requested") {
      return {
        service: "yc",
        response: jsonResponse(
          { ok: false, error: "intro_not_requested", introId, status: intro.status, intro },
          409,
        ),
      };
    }
    intro.status = verb === "accept" ? "accepted" : "declined";
    intro.updatedAtMs = nowMs;
    const eventType = verb === "accept" ? "intro.accepted" : "intro.declined";
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "yc", eventType, {
      type: eventType,
      intro,
    });
    return {
      service: "yc",
      response: jsonResponse({ ok: true, intro, event: eventType }, 200),
      requestSummary: { op: verb, introId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  return {
    service: "yc",
    response: jsonResponse({ ok: false, error: `Unhandled yc route ${method} ${path}` }, 404),
  };
}
