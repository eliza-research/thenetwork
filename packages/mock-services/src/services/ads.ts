import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { AdCampaignState } from "../state.ts";

const ADS_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

const BASE_CPM_CENTS: Record<AdCampaignState["platform"], number> = {
  meta_ads: 1150,
  google_ads: 1650,
  tiktok_ads: 850,
  reddit_ads: 920,
  x_ads: 1050,
};

const BASE_CTR: Record<AdCampaignState["platform"], number> = {
  meta_ads: 0.018,
  google_ads: 0.032,
  tiktok_ads: 0.022,
  reddit_ads: 0.016,
  x_ads: 0.015,
};

function unknownStatus(value: unknown, allowed: readonly string[]): boolean {
  return value !== undefined && !(typeof value === "string" && allowed.includes(value));
}

export function advanceAdAuctions(
  ctx: ServiceContext,
  hours = 1,
): { impressions: number; clicks: number; spentCents: number } {
  let totalImpressions = 0;
  let totalClicks = 0;
  let totalSpentCents = 0;
  const hourBucket = Math.floor(ctx.registry.clock.now() / 3_600_000);

  for (const camp of ctx.state.adCampaigns.values()) {
    if (camp.status !== "ACTIVE" || camp.dailyBudgetCents <= 0) continue;
    const rng = ctx.registry.forkRng(ctx.state, "ads_tick", camp.id, hourBucket);
    const hourlyBudget = Math.max(10, Math.round((camp.dailyBudgetCents / 24) * hours));
    const fatigueFactor = Math.max(0.35, 1 / (1 + Math.max(0, camp.frequency - 1.5) * 0.25));
    const effectiveCpm = Math.round(BASE_CPM_CENTS[camp.platform] * (1 + (camp.frequency - 1) * 0.12) * rng.range(0.85, 1.18));
    const impressions = Math.max(1, Math.round((hourlyBudget / Math.max(100, effectiveCpm)) * 1000));
    const effectiveCtr = BASE_CTR[camp.platform] * fatigueFactor * rng.range(0.8, 1.25);
    const clicks = Math.max(0, Math.round(impressions * effectiveCtr));

    camp.spentCents += hourlyBudget;
    camp.impressions += impressions;
    camp.clicks += clicks;
    camp.frequency = Number((camp.frequency + (impressions / 12_000) / Math.max(1, camp.creativeRotations + 1)).toFixed(3));

    totalImpressions += impressions;
    totalClicks += clicks;
    totalSpentCents += hourlyBudget;
  }

  return { impressions: totalImpressions, clicks: totalClicks, spentCents: totalSpentCents };
}

function extractCampaignAttributionId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of ["campaign_id", "campaignId", "click_id", "clickId", "fbclid", "gclid", "ttclid", "rdt_cid"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const nested = obj.custom_data ?? obj.user_data ?? obj.properties ?? obj.event ?? obj.conv;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return extractCampaignAttributionId(nested);
  }
  return undefined;
}

function incrementPlatformConversions(
  ctx: ServiceContext,
  platform: AdCampaignState["platform"],
  count = 1,
  rawEvent?: unknown,
): string | undefined {
  const hint = extractCampaignAttributionId(rawEvent);
  if (hint) {
    const direct = ctx.state.adCampaigns.get(hint);
    if (direct && direct.platform === platform) {
      direct.conversions += count;
      return direct.id;
    }
    for (const c of ctx.state.adCampaigns.values()) {
      if (c.platform === platform && (hint.includes(c.id) || c.id.includes(hint))) {
        c.conversions += count;
        return c.id;
      }
    }
  }
  for (const c of ctx.state.adCampaigns.values()) {
    if (c.platform === platform && c.status === "ACTIVE") {
      c.conversions += count;
      return c.id;
    }
  }
  return undefined;
}

export async function handleAdsRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/ads\/(meta|google|tiktok|reddit|x)(\/.*)?$/.exec(path);
  if (!match) return null;

  const shortPlatform = match[1] as "meta" | "google" | "tiktok" | "reddit" | "x";
  const service: AdCampaignState["platform"] = `${shortPlatform}_ads`;
  const subPath = match[2] ?? "/";
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, service, req.method, path, nowMs, ADS_RATE_LIMIT);
  const headers: Record<string, string> = {
    "x-rate-limit-limit": String(rl.result.limit),
    "x-rate-limit-remaining": String(rl.result.remaining),
    "x-rate-limit-reset": String(rl.result.resetAtSec),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec };

  if (!rl.result.allowed) {
    return {
      service,
      response: jsonResponse({ error: { code: 429, message: `${service} rate limit exceeded` } }, 429, headers),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  const body = req.method === "GET" || req.method === "HEAD" ? {} : await parseJsonBody(req);

  if (shortPlatform === "meta") {
    const campMatch = /^\/v\d+\.\d+\/act_([^/]+)\/(campaigns|adsets)$/.exec(subPath);
    if (req.method === "POST" && campMatch) {
      const accountId = campMatch[1]!;
      const kind = campMatch[2]!;
      if (kind === "campaigns" && body.special_ad_categories !== undefined && !Array.isArray(body.special_ad_categories)) {
        return {
          service,
          response: jsonResponse(
            { error: { code: 100, type: "OAuthException", message: "(#100) special_ad_categories must be an array" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      if (unknownStatus(body.status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse(
            { error: { code: 100, type: "OAuthException", message: "(#100) Invalid parameter: status must be ACTIVE or PAUSED" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      const id = ctx.registry.nextId(ctx.state, kind === "adsets" ? "meta_as" : "meta_c");
      const campaign: AdCampaignState = {
        id,
        platform: "meta_ads",
        accountId,
        name: strField(body, "name", `Meta Campaign ${id}`),
        city: strField(body, "city", "nyc"),
        desireLane: strField(body, "desire_lane", "friends_belonging"),
        dailyBudgetCents: Math.max(100, numField(body, "daily_budget", 5000)),
        spentCents: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        frequency: 1,
        creativeRotations: 0,
        destinationUrl: strField(body, "destination_url", "https://ntwrk.party"),
        status: strField(body, "status", "ACTIVE") === "PAUSED" ? "PAUSED" : "ACTIVE",
        createdAtMs: nowMs,
      };
      ctx.state.adCampaigns.set(id, campaign);
      const specialAdCategories = Array.isArray(body.special_ad_categories)
        ? body.special_ad_categories.map(String)
        : [];
      return {
        service,
        response: jsonResponse({ id, success: true, special_ad_categories: specialAdCategories }, 200, headers),
        responseSummary: { id, special_ad_categories: specialAdCategories },
        rateLimit: rateMeta,
      };
    }

    const insightMatch = /^\/v\d+\.\d+\/act_([^/]+)\/insights$/.exec(subPath);
    if (req.method === "GET" && insightMatch) {
      const accountId = insightMatch[1]!;
      const rows = [...ctx.state.adCampaigns.values()]
        .filter((c) => c.platform === "meta_ads" && c.accountId === accountId)
        .map((c) => ({
          campaign_id: c.id,
          campaign_name: c.name,
          status: c.status,
          daily_budget: String(c.dailyBudgetCents),
          impressions: String(c.impressions),
          clicks: String(c.clicks),
          spend: (c.spentCents / 100).toFixed(2),
          frequency: c.frequency.toFixed(2),
          actions: [{ action_type: "lead", value: String(c.conversions) }],
        }));
      return { service, response: jsonResponse({ data: rows }, 200, headers), rateLimit: rateMeta };
    }

    const capiMatch = /^\/v\d+\.\d+\/([^/]+)\/events$/.exec(subPath);
    if (req.method === "POST" && capiMatch) {
      const pixelId = capiMatch[1]!;
      const events = Array.isArray(body.data) ? body.data : [];
      const attributed: string[] = [];
      for (const ev of events) {
        if (ev && typeof ev === "object" && !Array.isArray(ev)) {
          const evObj = ev as Record<string, unknown>;
          if (evObj.action_source !== undefined && (typeof evObj.action_source !== "string" || !evObj.action_source.trim())) {
            return {
              service,
              response: jsonResponse(
                { error: { code: 100, type: "OAuthException", message: "(#100) Invalid parameter: action_source must be a non-empty string" } },
                400,
                headers,
              ),
              rateLimit: rateMeta,
            };
          }
        }
        const cid = incrementPlatformConversions(ctx, "meta_ads", 1, ev);
        if (cid) attributed.push(cid);
        ctx.state.adConversions.push({ platform: "meta_ads", pixelId, campaignId: cid, atMs: nowMs, event: ev });
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "ads", "conversion.recorded", {
        platform: "meta_ads",
        pixelId,
        count: events.length,
        campaignIds: attributed,
      });
      return {
        service,
        response: jsonResponse({ events_received: events.length, attributed_campaigns: attributed, fbtrace_id: ctx.registry.nextId(ctx.state, "fb") }, 200, headers),
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }

    const updateMatch = /^\/v\d+\.\d+\/([^/]+)$/.exec(subPath);
    if (req.method === "POST" && updateMatch) {
      const campaignId = decodeURIComponent(updateMatch[1]!);
      const campaign = ctx.state.adCampaigns.get(campaignId);
      if (!campaign || campaign.platform !== "meta_ads") {
        return { service, response: jsonResponse({ error: { code: 100, message: `Campaign ${campaignId} not found` } }, 404, headers), rateLimit: rateMeta };
      }
      if (unknownStatus(body.status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse(
            { error: { code: 100, type: "OAuthException", message: "(#100) Invalid parameter: status must be ACTIVE or PAUSED" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      const nextStatus = strField(body, "status");
      if (nextStatus === "ACTIVE" || nextStatus === "PAUSED") {
        campaign.status = nextStatus;
      }
      if (body.daily_budget !== undefined) {
        campaign.dailyBudgetCents = Math.max(100, numField(body, "daily_budget", campaign.dailyBudgetCents));
      }
      return {
        service,
        response: jsonResponse({ id: campaign.id, success: true, status: campaign.status, daily_budget: campaign.dailyBudgetCents }, 200, headers),
        responseSummary: { id: campaign.id, status: campaign.status },
        rateLimit: rateMeta,
      };
    }
  }

  if (shortPlatform === "google") {
    const budgetMutateMatch = /^\/v\d+\/customers\/([^/]+)\/campaignBudgets:mutate$/.exec(subPath);
    if (req.method === "POST" && budgetMutateMatch) {
      const customerId = budgetMutateMatch[1]!;
      const ops = Array.isArray(body.operations) ? (body.operations as Array<Record<string, unknown>>) : [];
      const results = (ops.length > 0 ? ops : [body]).map(() => {
        const budgetId = ctx.registry.nextId(ctx.state, "gads_b");
        return { resourceName: `customers/${customerId}/campaignBudgets/${budgetId}` };
      });
      return {
        service,
        response: jsonResponse({ results }, 200, headers),
        responseSummary: { budgetsCreated: results.length },
        rateLimit: rateMeta,
      };
    }

    const mutateMatch = /^\/v\d+\/customers\/([^/]+)\/(?:campaigns|googleAds):mutate$/.exec(subPath);
    if (req.method === "POST" && mutateMatch) {
      const customerId = mutateMatch[1]!;
      const ops = Array.isArray(body.operations) ? (body.operations as Array<Record<string, unknown>>) : [];
      const mutateOps = Array.isArray(body.mutateOperations) ? (body.mutateOperations as Array<Record<string, unknown>>) : [];
      const firstUpdate = ops[0]?.update as Record<string, unknown> | undefined;
      if (firstUpdate && typeof firstUpdate.resourceName === "string") {
        const resourceMatch = /^customers\/([^/]+)\/campaigns\/([^/]+)$/.exec(firstUpdate.resourceName);
        const targetId = resourceMatch?.[2];
        const target = targetId ? ctx.state.adCampaigns.get(targetId) : undefined;
        if (!target || target.platform !== "google_ads") {
          return { service, response: jsonResponse({ error: { code: 404, message: `Campaign ${firstUpdate.resourceName} not found` } }, 404, headers), rateLimit: rateMeta };
        }
        if (unknownStatus(firstUpdate.status, ["ENABLED", "PAUSED"])) {
          return {
            service,
            response: jsonResponse({ error: { code: 400, message: "Invalid status: must be ENABLED or PAUSED" } }, 400, headers),
            rateLimit: rateMeta,
          };
        }
        if (firstUpdate.status === "PAUSED") target.status = "PAUSED";
        else if (firstUpdate.status === "ENABLED") target.status = "ACTIVE";
        return {
          service,
          response: jsonResponse({ results: [{ resourceName: firstUpdate.resourceName }] }, 200, headers),
          responseSummary: { resourceName: firstUpdate.resourceName, status: target.status },
          rateLimit: rateMeta,
        };
      }
      const id = ctx.registry.nextId(ctx.state, "gads_c");
      const atomicBudgetOp = mutateOps.find((op) => op.campaignBudgetOperation && typeof op.campaignBudgetOperation === "object");
      const atomicCampaignOp = mutateOps.find((op) => op.campaignOperation && typeof op.campaignOperation === "object");
      const atomicBudgetCreate = (atomicBudgetOp?.campaignBudgetOperation as Record<string, unknown> | undefined)?.create as Record<string, unknown> | undefined;
      const atomicCampaignCreate = (atomicCampaignOp?.campaignOperation as Record<string, unknown> | undefined)?.create as Record<string, unknown> | undefined;
      const firstCreate =
        atomicCampaignCreate ??
        (ops[0]?.create as Record<string, unknown> | undefined) ??
        body;
      if (unknownStatus(firstCreate.status, ["ENABLED", "PAUSED"])) {
        return {
          service,
          response: jsonResponse({ error: { code: 400, message: "Invalid status: must be ENABLED or PAUSED" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      const budgetMicros =
        numField(atomicBudgetCreate ?? {}, "amountMicros", 0) ||
        Number(atomicBudgetCreate?.amountMicros ?? 0) ||
        numField(firstCreate, "budgetMicros", 0) ||
        numField(firstCreate, "budget_micros", 0);
      const dailyBudgetCents = budgetMicros > 0
        ? Math.max(100, Math.round(budgetMicros / 10_000))
        : Math.max(100, numField(firstCreate, "daily_budget_cents", 6000));
      const campaign: AdCampaignState = {
        id,
        platform: "google_ads",
        accountId: customerId,
        name: strField(firstCreate, "name", `Google Campaign ${id}`),
        city: strField(firstCreate, "city", "nyc"),
        desireLane: strField(firstCreate, "desire_lane", "career_money"),
        dailyBudgetCents,
        spentCents: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        frequency: 1,
        creativeRotations: 0,
        destinationUrl: strField(firstCreate, "destination_url", "https://peon.biz"),
        status: strField(firstCreate, "status", "ENABLED") === "PAUSED" ? "PAUSED" : "ACTIVE",
        createdAtMs: nowMs,
      };
      ctx.state.adCampaigns.set(id, campaign);
      const resourceName = `customers/${customerId}/campaigns/${id}`;
      const respPayload = mutateOps.length > 0
        ? {
            mutateOperationResponses: [
              ...(atomicBudgetCreate ? [{ campaignBudgetResult: { resourceName: `customers/${customerId}/campaignBudgets/${ctx.registry.nextId(ctx.state, "gads_b")}` } }] : []),
              { campaignResult: { resourceName } },
            ],
            results: [{ resourceName }],
          }
        : { results: [{ resourceName }] };
      return {
        service,
        response: jsonResponse(respPayload, 200, headers),
        responseSummary: { id, resourceName, dailyBudgetCents },
        rateLimit: rateMeta,
      };
    }

    const searchStreamMatch = /^\/v\d+\/customers\/([^/]+)\/googleAds:(searchStream|search)$/.exec(subPath);
    if (req.method === "POST" && searchStreamMatch) {
      const customerId = searchStreamMatch[1]!;
      const mode = searchStreamMatch[2]!;
      const results = [...ctx.state.adCampaigns.values()]
        .filter((c) => c.platform === "google_ads" && c.accountId === customerId)
        .map((c) => ({
          campaign: {
            id: c.id,
            name: c.name,
            status: c.status === "ACTIVE" ? "ENABLED" : c.status,
          },
          campaignBudget: { amountMicros: String(c.dailyBudgetCents * 10_000) },
          metrics: {
            impressions: String(c.impressions),
            clicks: String(c.clicks),
            costMicros: String(c.spentCents * 10_000),
            conversions: c.conversions,
          },
        }));
      const payload = mode === "searchStream" ? [{ results }] : { results };
      return { service, response: jsonResponse(payload, 200, headers), rateLimit: rateMeta };
    }

    const convMatch = /^\/v\d+\/customers\/([^/:]+):uploadClickConversions$/.exec(subPath);
    if (req.method === "POST" && convMatch) {
      const customerId = convMatch[1]!;
      const conversions = Array.isArray(body.conversions)
        ? body.conversions
        : body.event || body.event_id || body.conversionAction
          ? [body]
          : [];
      const attributed: string[] = [];
      for (const conv of conversions) {
        const cid = incrementPlatformConversions(ctx, "google_ads", 1, conv);
        if (cid) attributed.push(cid);
        ctx.state.adConversions.push({ platform: "google_ads", customerId, campaignId: cid, atMs: nowMs, conv });
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "ads", "conversion.recorded", {
        platform: "google_ads",
        customerId,
        count: conversions.length,
        campaignIds: attributed,
      });
      return {
        service,
        response: jsonResponse(
          {
            results: conversions.map((conv, i) => {
              const cObj = conv && typeof conv === "object" && !Array.isArray(conv) ? (conv as Record<string, unknown>) : {};
              return {
                index: i,
                status: "UPLOADED",
                ...(typeof cObj.gclid === "string" ? { gclid: cObj.gclid } : {}),
                ...(typeof cObj.conversionAction === "string" ? { conversionAction: cObj.conversionAction } : {}),
                ...(typeof cObj.conversionDateTime === "string" ? { conversionDateTime: cObj.conversionDateTime } : {}),
              };
            }),
            attributed_campaigns: attributed,
          },
          200,
          headers,
        ),
        responseSummary: { uploaded: conversions.length },
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }
  }

  if (shortPlatform === "tiktok") {
    const normSub = subPath.replace(/^\/v1\.3(?=\/open_api\/v1\.3\/)/, "").replace(/^\/v1\.3\//, "/open_api/v1.3/");
    if (req.method === "POST" && (normSub === "/open_api/v1.3/campaign/create" || normSub === "/campaign/create")) {
      const id = ctx.registry.nextId(ctx.state, "ttads_c");
      const advId = strField(body, "advertiser_id", "adv_default");
      const campaign: AdCampaignState = {
        id,
        platform: "tiktok_ads",
        accountId: advId,
        name: strField(body, "campaign_name", `TikTok Campaign ${id}`),
        city: strField(body, "city", "nyc"),
        desireLane: strField(body, "desire_lane", "love_dating"),
        dailyBudgetCents: Math.max(100, Math.round(numField(body, "budget", 50) * 100)),
        spentCents: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        frequency: 1,
        creativeRotations: 0,
        destinationUrl: strField(body, "destination_url", "https://slop.date"),
        status: "ACTIVE",
        createdAtMs: nowMs,
      };
      ctx.state.adCampaigns.set(id, campaign);
      return { service, response: jsonResponse({ code: 0, message: "OK", data: { campaign_id: id } }, 200, headers), responseSummary: { campaign_id: id }, rateLimit: rateMeta };
    }

    if ((req.method === "GET" || req.method === "POST") && normSub === "/open_api/v1.3/report/integrated/get") {
      const list = [...ctx.state.adCampaigns.values()]
        .filter((c) => c.platform === "tiktok_ads")
        .map((c) => ({
          dimensions: { campaign_id: c.id },
          metrics: {
            spend: (c.spentCents / 100).toFixed(2),
            impressions: String(c.impressions),
            clicks: String(c.clicks),
            conversion: String(c.conversions),
          },
        }));
      return { service, response: jsonResponse({ code: 0, message: "OK", data: { list } }, 200, headers), rateLimit: rateMeta };
    }

    if (req.method === "POST" && normSub === "/open_api/v1.3/event/track") {
      const cid = incrementPlatformConversions(ctx, "tiktok_ads", 1, body);
      ctx.state.adConversions.push({ platform: "tiktok_ads", campaignId: cid, atMs: nowMs, body });
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "ads", "conversion.recorded", {
        platform: "tiktok_ads",
        count: 1,
        campaignIds: cid ? [cid] : [],
      });
      return {
        service,
        response: jsonResponse({ code: 0, message: "OK", data: { campaign_id: cid ?? null } }, 200, headers),
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }

    if (req.method === "POST" && (normSub === "/open_api/v1.3/campaign/status/update" || normSub === "/campaign/status/update")) {
      const ids = Array.isArray(body.campaign_ids) ? body.campaign_ids.map(String) : [];
      const operationStatus = strField(body, "operation_status", "");
      const nextStatus =
        operationStatus === "DISABLE" ? "PAUSED" : operationStatus === "ENABLE" ? "ACTIVE" : null;
      if (nextStatus === null) {
        return { service, response: jsonResponse({ code: 40001, message: "Invalid operation_status" }, 400, headers), rateLimit: rateMeta };
      }
      for (const cid of ids) {
        const camp = ctx.state.adCampaigns.get(cid);
        if (!camp || camp.platform !== "tiktok_ads") {
          return { service, response: jsonResponse({ code: 40001, message: `Campaign ${cid} not found` }, 404, headers), rateLimit: rateMeta };
        }
        camp.status = nextStatus;
      }
      return { service, response: jsonResponse({ code: 0, message: "OK", data: {} }, 200, headers), rateLimit: rateMeta };
    }
  }

  if (shortPlatform === "reddit") {
    const campMatch = /^\/api\/v3\/ad_accounts\/([^/]+)\/campaigns$/.exec(subPath);
    if (req.method === "POST" && campMatch) {
      const accountId = campMatch[1]!;
      const id = ctx.registry.nextId(ctx.state, "rdads_c");
      const dataObj = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
      if (unknownStatus(dataObj.configured_status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse({ error: { code: 400, message: "Invalid configured_status: must be ACTIVE or PAUSED" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      const budgetMicro = numField(dataObj, "daily_budget_micro", 0);
      const dailyBudgetCents = budgetMicro > 0
        ? Math.max(100, Math.round(budgetMicro / 10_000))
        : Math.max(100, numField(dataObj, "daily_budget_cents", 4000));
      const campaign: AdCampaignState = {
        id,
        platform: "reddit_ads",
        accountId,
        name: strField(dataObj, "name", `Reddit Campaign ${id}`),
        city: strField(dataObj, "city", "nyc"),
        desireLane: strField(dataObj, "desire_lane", "friends_belonging"),
        dailyBudgetCents,
        spentCents: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        frequency: 1,
        creativeRotations: 0,
        destinationUrl: strField(dataObj, "destination_url", "https://friends.help"),
        status: strField(dataObj, "configured_status", "ACTIVE") === "PAUSED" ? "PAUSED" : "ACTIVE",
        createdAtMs: nowMs,
      };
      ctx.state.adCampaigns.set(id, campaign);
      return { service, response: jsonResponse({ data: { id, account_id: accountId, name: campaign.name, configured_status: campaign.status } }, 201, headers), responseSummary: { id }, rateLimit: rateMeta };
    }

    const updateMatch = /^\/api\/v3\/ad_accounts\/([^/]+)\/campaigns\/([^/]+)$/.exec(subPath);
    if (req.method === "PATCH" && updateMatch) {
      const accountId = updateMatch[1]!;
      const campaignId = decodeURIComponent(updateMatch[2]!);
      const campaign = ctx.state.adCampaigns.get(campaignId);
      if (!campaign || campaign.platform !== "reddit_ads" || campaign.accountId !== accountId) {
        return { service, response: jsonResponse({ error: { code: 404, message: `Campaign ${campaignId} not found` } }, 404, headers), rateLimit: rateMeta };
      }
      const dataObj = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, unknown>;
      if (unknownStatus(dataObj.configured_status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse({ error: { code: 400, message: "Invalid configured_status: must be ACTIVE or PAUSED" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      const nextStatus = strField(dataObj, "configured_status", "");
      if (nextStatus === "ACTIVE" || nextStatus === "PAUSED") {
        campaign.status = nextStatus;
      }
      return { service, response: jsonResponse({ data: { id: campaign.id, account_id: accountId, name: campaign.name, configured_status: campaign.status } }, 200, headers), responseSummary: { id: campaign.id, status: campaign.status }, rateLimit: rateMeta };
    }

    const reportMatch = /^\/api\/v3\/ad_accounts\/([^/]+)\/reports$/.exec(subPath);
    if ((req.method === "GET" || req.method === "POST") && reportMatch) {
      const accountId = reportMatch[1]!;
      const data = [...ctx.state.adCampaigns.values()]
        .filter((c) => c.platform === "reddit_ads" && c.accountId === accountId)
        .map((c) => ({
          campaign_id: c.id,
          impressions: c.impressions,
          clicks: c.clicks,
          spend: c.spentCents * 10_000,
          conversions: c.conversions,
        }));
      return { service, response: jsonResponse({ data }, 200, headers), rateLimit: rateMeta };
    }

    const convMatch = /^\/api\/v3\/ad_accounts\/([^/]+)\/conversions_events$/.exec(subPath);
    if (req.method === "POST" && convMatch) {
      const accountId = convMatch[1]!;
      const events = Array.isArray(body.events) ? body.events : [body];
      const attributed: string[] = [];
      for (const ev of events) {
        const cid = incrementPlatformConversions(ctx, "reddit_ads", 1, ev);
        if (cid) attributed.push(cid);
        ctx.state.adConversions.push({ platform: "reddit_ads", accountId, campaignId: cid, atMs: nowMs, ev });
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "ads", "conversion.recorded", {
        platform: "reddit_ads",
        accountId,
        count: events.length,
        campaignIds: attributed,
      });
      return {
        service,
        response: jsonResponse({ message: "Events received", count: events.length, attributed_campaigns: attributed }, 200, headers),
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }
  }

  if (shortPlatform === "x") {
    const campMatch = /^\/12\/accounts\/([^/]+)\/campaigns$/.exec(subPath);
    if (req.method === "POST" && campMatch) {
      const accountId = campMatch[1]!;
      if (unknownStatus(body.entity_status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse({ error: { code: 400, message: "Invalid entity_status: must be ACTIVE or PAUSED" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      const id = ctx.registry.nextId(ctx.state, "xads_c");
      const budgetMicro = numField(body, "daily_budget_amount_local_micro", 0);
      const dailyBudgetCents = budgetMicro > 0
        ? Math.max(100, Math.round(budgetMicro / 10_000))
        : Math.max(100, numField(body, "daily_budget_cents", 5000));
      const campaign: AdCampaignState = {
        id,
        platform: "x_ads",
        accountId,
        name: strField(body, "name", `X Campaign ${id}`),
        city: strField(body, "city", "nyc"),
        desireLane: strField(body, "desire_lane", "career_money"),
        dailyBudgetCents,
        spentCents: 0,
        impressions: 0,
        clicks: 0,
        conversions: 0,
        frequency: 1,
        creativeRotations: 0,
        destinationUrl: strField(body, "destination_url", "https://ntwrk.party"),
        status: strField(body, "entity_status", "ACTIVE") === "PAUSED" ? "PAUSED" : "ACTIVE",
        createdAtMs: nowMs,
      };
      ctx.state.adCampaigns.set(id, campaign);
      return { service, response: jsonResponse({ data: { id, name: campaign.name, entity_status: campaign.status } }, 201, headers), responseSummary: { id }, rateLimit: rateMeta };
    }

    const updateMatch = /^\/12\/accounts\/([^/]+)\/campaigns\/([^/]+)$/.exec(subPath);
    if (req.method === "PUT" && updateMatch) {
      const accountId = updateMatch[1]!;
      const campaignId = decodeURIComponent(updateMatch[2]!);
      const campaign = ctx.state.adCampaigns.get(campaignId);
      if (!campaign || campaign.platform !== "x_ads" || campaign.accountId !== accountId) {
        return { service, response: jsonResponse({ error: { code: 404, message: `Campaign ${campaignId} not found` } }, 404, headers), rateLimit: rateMeta };
      }
      if (unknownStatus(body.entity_status, ["ACTIVE", "PAUSED"])) {
        return {
          service,
          response: jsonResponse({ error: { code: 400, message: "Invalid entity_status: must be ACTIVE or PAUSED" } }, 400, headers),
          rateLimit: rateMeta,
        };
      }
      const nextStatus = strField(body, "entity_status", "");
      if (nextStatus === "ACTIVE" || nextStatus === "PAUSED") {
        campaign.status = nextStatus;
      }
      return { service, response: jsonResponse({ data: { id: campaign.id, name: campaign.name, entity_status: campaign.status } }, 200, headers), responseSummary: { id: campaign.id, status: campaign.status }, rateLimit: rateMeta };
    }

    const statsMatch = /^\/12\/accounts\/([^/]+)\/stats$/.exec(subPath);
    if (req.method === "GET" && statsMatch) {
      const accountId = statsMatch[1]!;
      const data = [...ctx.state.adCampaigns.values()]
        .filter((c) => c.platform === "x_ads" && c.accountId === accountId)
        .map((c) => ({
          id: c.id,
          impressions: c.impressions,
          clicks: c.clicks,
          billed_charge_local_micro: c.spentCents * 10_000,
          conversions: c.conversions,
        }));
      return { service, response: jsonResponse({ data }, 200, headers), rateLimit: rateMeta };
    }

    const convMatch = /^\/12\/accounts\/([^/]+)\/measurement\/conversions$/.exec(subPath);
    if (req.method === "POST" && convMatch) {
      const accountId = convMatch[1]!;
      const conversions = Array.isArray(body.conversions) ? body.conversions : [body];
      const attributed: string[] = [];
      for (const conv of conversions) {
        const cid = incrementPlatformConversions(ctx, "x_ads", 1, conv);
        if (cid) attributed.push(cid);
        ctx.state.adConversions.push({ platform: "x_ads", accountId, campaignId: cid, atMs: nowMs, conv });
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "ads", "conversion.recorded", {
        platform: "x_ads",
        accountId,
        count: conversions.length,
        campaignIds: attributed,
      });
      return {
        service,
        response: jsonResponse({ conversions_processed: conversions.length, attributed_campaigns: attributed, request_id: ctx.registry.nextId(ctx.state, "xconv") }, 200, headers),
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }
  }

  return {
    service,
    response: jsonResponse({ error: `Unhandled ${service} route ${req.method} ${subPath}` }, 404, headers),
    rateLimit: rateMeta,
  };
}
