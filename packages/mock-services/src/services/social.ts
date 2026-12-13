import type { RateLimitConfig } from "../chaos.ts";
import { jsonResponse, parseFormBody, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { LinkedInInvitationRecord, SocialAccountState, SocialPlatform, SocialPostRecord } from "../state.ts";
import { normalizeLinkedInSlug } from "../world/population.ts";
import { getCitizensRegistry, onCitizenOutboundTouch, resolveCitizen, triggerCitizenEvent } from "./citizens.ts";

const PLATFORM_RATE_LIMITS: Record<SocialPlatform, RateLimitConfig> = {
  x: { limit: 50, windowMs: 15 * 60_000 },
  instagram: { limit: 40, windowMs: 60 * 60_000 },
  tiktok: { limit: 30, windowMs: 60 * 60_000 },
  reddit: { limit: 60, windowMs: 10 * 60_000 },
  linkedin: { limit: 45, windowMs: 60 * 60_000 },
  discord: { limit: 50, windowMs: 60_000 },
  youtube_shorts: { limit: 30, windowMs: 60 * 60_000 },
};

function getOrCreateAccount(
  ctx: ServiceContext,
  platform: SocialPlatform,
  handle: string,
): SocialAccountState {
  const norm = handle.trim().replace(/^@/, "").toLowerCase() || "brand_default";
  const key = `${platform}:${norm}`;
  let acc = ctx.state.socialAccounts.get(key);
  if (!acc) {
    acc = {
      platform,
      handle: norm,
      userId: ctx.registry.nextId(ctx.state, `${platform}_u`),
      warmupDays: 30,
      reputation: 0.9,
      shadowbanned: false,
      locked: false,
      captchaRequired: false,
      spamReports: 0,
    };
    ctx.state.socialAccounts.set(key, acc);
  }
  return acc;
}

function resolveHandle(req: Request, body: Record<string, unknown>): string {
  const headerHandle = req.headers.get("x-mock-account") ?? req.headers.get("x-account-handle");
  if (headerHandle?.trim()) return headerHandle.trim();
  const fromBody =
    strField(body, "author") ||
    strField(body, "handle") ||
    strField(body, "username") ||
    strField(body, "account");
  if (fromBody) return fromBody;
  return "ntwrk_official";
}

function buildRateHeaders(
  platform: SocialPlatform,
  rl: { limit: number; remaining: number; used: number; resetAtSec: number; resetAfterSec: number; retryAfterSec: number },
): Record<string, string> {
  const common: Record<string, string> = {
    "x-rate-limit-limit": String(rl.limit),
    "x-rate-limit-remaining": String(rl.remaining),
    "x-rate-limit-reset": String(rl.resetAtSec),
  };
  if (rl.retryAfterSec > 0) {
    common["retry-after"] = String(rl.retryAfterSec);
  }
  if (platform === "instagram") {
    const pct = Math.min(100, Math.round((rl.used / Math.max(1, rl.limit)) * 100));
    common["x-app-usage"] = JSON.stringify({ call_count: pct, total_cputime: pct, total_time: pct });
  } else if (platform === "reddit") {
    common["x-ratelimit-used"] = String(rl.used);
    common["x-ratelimit-remaining"] = String(rl.remaining);
    common["x-ratelimit-reset"] = String(rl.resetAfterSec);
  } else if (platform === "discord") {
    common["x-ratelimit-bucket"] = `discord_${platform}_route`;
    common["x-ratelimit-limit"] = String(rl.limit);
    common["x-ratelimit-remaining"] = String(rl.remaining);
    common["x-ratelimit-reset-after"] = rl.resetAfterSec.toFixed(2);
  } else if (platform === "linkedin") {
    common["x-li-ratelimit-remaining"] = String(rl.remaining);
  } else if (platform === "tiktok") {
    common["x-ratelimit-limit"] = String(rl.limit);
    common["x-ratelimit-remaining"] = String(rl.remaining);
    common["x-ratelimit-reset"] = String(rl.resetAtSec);
  }
  return common;
}

function checkAccountChaos(
  ctx: ServiceContext,
  platform: SocialPlatform,
  path: string,
  acc: SocialAccountState,
  rateHeaders: Record<string, string>,
): { blocked?: ServiceResult; shadowbanned: boolean; reachMultiplier: number; chaosRuleId?: string } {
  const nowMs = ctx.registry.clock.now();
  const lockRule = ctx.chaos.domainFaultOf(platform, path, nowMs, "account_lock", ctx.state.sessionId);
  const isLocked =
    acc.locked ||
    (lockRule !== null &&
      (lockRule.fault.accounts.length === 0 ||
        lockRule.fault.accounts.includes(acc.handle) ||
        lockRule.fault.accounts.includes("*")));
  if (isLocked) {
    acc.locked = true;
    const body =
      platform === "x"
        ? { errors: [{ code: 326, message: "To protect our users from spam, this account is temporarily locked." }] }
        : platform === "instagram"
          ? { error: { code: 368, message: "Action blocked: account restricted." } }
          : { error: { code: "account_locked", message: `${platform} account @${acc.handle} is locked` } };
    return {
      blocked: {
        service: platform,
        response: jsonResponse(body, 403, rateHeaders),
        responseSummary: body as Record<string, unknown>,
        chaosApplied: lockRule?.rule.id ?? "account_locked",
      },
      shadowbanned: false,
      reachMultiplier: 0,
      chaosRuleId: lockRule?.rule.id,
    };
  }

  const captchaRule = ctx.chaos.domainFaultOf(platform, path, nowMs, "captcha_wave", ctx.state.sessionId);
  const rng = ctx.registry.forkRng(ctx.state, "captcha", platform, acc.handle, nowMs, ctx.state.seq);
  const needsCaptcha =
    acc.captchaRequired ||
    (captchaRule !== null && rng.bool(Math.max(0, Math.min(1, captchaRule.fault.probability))));
  if (needsCaptcha) {
    const body =
      platform === "x"
        ? { errors: [{ code: 261, message: "Challenge required: captcha verification needed." }], challenge_required: true }
        : platform === "instagram"
          ? { error: { code: 400, error_subcode: 2207026, message: "checkpoint_required" }, challenge_required: true }
          : platform === "tiktok"
            ? { error: { code: 10008, message: "captcha_challenge" }, challenge_required: true }
            : platform === "discord"
              ? { code: 40000, captcha_key: ["captcha-required"], challenge_required: true }
              : { error: { code: "captcha_required", message: "Human verification challenge required" }, challenge_required: true };
    const status = platform === "instagram" || platform === "discord" ? 400 : 403;
    return {
      blocked: {
        service: platform,
        response: jsonResponse(body, status, rateHeaders),
        responseSummary: body as Record<string, unknown>,
        chaosApplied: captchaRule?.rule.id ?? "captcha_required",
      },
      shadowbanned: false,
      reachMultiplier: 0,
      chaosRuleId: captchaRule?.rule.id,
    };
  }

  const shadowRule = ctx.chaos.domainFaultOf(platform, path, nowMs, "shadowban_wave", ctx.state.sessionId);
  const shadowActive =
    acc.shadowbanned ||
    (shadowRule !== null &&
      (!shadowRule.fault.accounts?.length ||
        shadowRule.fault.accounts.includes(acc.handle) ||
        shadowRule.fault.accounts.includes("*")));
  const reachMultiplier = shadowActive ? Math.max(0, Math.min(0.03, shadowRule?.fault.reachMultiplier ?? 0)) : 1;
  return {
    shadowbanned: shadowActive,
    reachMultiplier,
    chaosRuleId: shadowActive ? (shadowRule?.rule.id ?? "account_shadowbanned") : undefined,
  };
}

function createPost(
  ctx: ServiceContext,
  platform: SocialPlatform,
  acc: SocialAccountState,
  text: string,
  shadowbanned: boolean,
  reachMultiplier: number,
  channelOrSubreddit?: string,
  initialStatus: SocialPostRecord["status"] = "published",
): SocialPostRecord {
  const nowMs = ctx.registry.clock.now();
  const id = ctx.registry.nextId(ctx.state, `${platform}_post`);
  const rng = ctx.registry.forkRng(ctx.state, "social_reach", id);
  const baseImpressions = rng.int(120, 2200);
  const impressions = shadowbanned ? Math.floor(baseImpressions * reachMultiplier) : baseImpressions;
  const likes = shadowbanned ? 0 : Math.floor(impressions * rng.range(0.02, 0.09));
  const replies = shadowbanned ? 0 : Math.floor(impressions * rng.range(0.004, 0.02));
  const clicks = shadowbanned ? 0 : Math.floor(impressions * rng.range(0.008, 0.035));
  const shares = shadowbanned ? 0 : Math.floor(likes * rng.range(0.05, 0.25));
  const post: SocialPostRecord = {
    id,
    platform,
    authorHandle: acc.handle,
    text,
    channelOrSubreddit,
    createdAtMs: nowMs,
    shadowbanned,
    impressions,
    likes,
    replies,
    clicks,
    shares,
    status: initialStatus,
    comments: [],
  };
  ctx.state.socialPosts.set(id, post);
  return post;
}

export function advanceSocialEngagement(ctx: ServiceContext, hours = 1): { updatedPosts: number; newClicks: number } {
  let updatedPosts = 0;
  let newClicks = 0;
  const nowMs = ctx.registry.clock.now();
  for (const post of ctx.state.socialPosts.values()) {
    if (post.status !== "published" || post.shadowbanned) continue;
    const ageHours = Math.max(1, (nowMs - post.createdAtMs) / 3_600_000);
    if (ageHours > 72) continue;
    const decay = Math.exp(-ageHours / 24);
    const rng = ctx.registry.forkRng(ctx.state, "social_tick", post.id, Math.floor(nowMs / 3_600_000));
    const addedImpressions = Math.max(0, Math.round(rng.int(30, 450) * decay * hours));
    const addedClicks = Math.floor(addedImpressions * rng.range(0.008, 0.03));
    post.impressions += addedImpressions;
    post.likes += Math.floor(addedImpressions * rng.range(0.02, 0.07));
    post.clicks += addedClicks;
    newClicks += addedClicks;
    updatedPosts += 1;
  }
  return { updatedPosts, newClicks };
}

export async function triggerSocialInbound(
  ctx: ServiceContext,
  input: {
    platform: SocialPlatform;
    fromHandle: string;
    toHandle?: string;
    text: string;
    kind?: "dm" | "comment" | "reply";
    postId?: string;
  },
): Promise<{ eventId: string; optOutDetected: boolean; deliveries: number }> {
  const nowMs = ctx.registry.clock.now();
  const eventId = ctx.registry.nextId(ctx.state, `${input.platform}_in`);
  const toHandle = input.toHandle ?? "ntwrk_official";
  const optOutDetected = /\b(stop|unsubscribe|opt[- ]?out|leave me alone)\b/i.test(input.text);

  if (input.kind === "comment" && input.postId) {
    const post = ctx.state.socialPosts.get(input.postId);
    if (post) {
      post.comments.push({ id: eventId, author: input.fromHandle, text: input.text, createdAtMs: nowMs });
      post.replies += 1;
    }
  } else {
    ctx.state.socialDms.push({
      id: eventId,
      platform: input.platform,
      fromHandle: input.fromHandle,
      toHandle,
      text: input.text,
      createdAtMs: nowMs,
      delivered: true,
    });
  }

  const eventType = input.kind === "comment" ? "comment.received" : "dm.received";
  const payload: Record<string, unknown> = {
    id: eventId,
    platform: input.platform,
    type: eventType,
    handle: input.fromHandle,
    from_handle: input.fromHandle,
    to_handle: toHandle,
    text: input.text,
    opt_out: optOutDetected,
    ...(input.postId ? { post_id: input.postId } : {}),
    received_at: new Date(nowMs).toISOString(),
  };
  const deliveries = await ctx.webhooks.dispatch(ctx.state, input.platform, eventType, payload);
  return { eventId, optOutDetected, deliveries: deliveries.length };
}

export async function handleSocialRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/social\/(x|instagram|tiktok|reddit|linkedin|discord|youtube_shorts|youtube)(\/.*)?$/.exec(path);
  if (!match) return null;

  const platform: SocialPlatform = match[1] === "youtube" ? "youtube_shorts" : (match[1] as SocialPlatform);
  const subPath = match[2] ?? "/";
  const nowMs = ctx.registry.clock.now();

  if (platform === "tiktok" && req.method === "PUT" && /^\/upload\/[^/]+$/.test(subPath)) {
    const uploadId = decodeURIComponent(subPath.slice("/upload/".length));
    const buf = new Uint8Array(await req.arrayBuffer());
    const post = ctx.state.socialPosts.get(uploadId);
    if (post && post.platform === "tiktok") {
      post.status = "published";
    }
    return {
      service: "tiktok",
      response: jsonResponse(
        {
          data: { publish_id: uploadId, upload_status: "UPLOADED", bytes: buf.byteLength },
          error: { code: "ok", message: "" },
        },
        200,
      ),
      requestSummary: { uploadId, bytes: buf.byteLength },
      responseSummary: { publish_id: uploadId, bytes: buf.byteLength },
    };
  }

  const isForm = (req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded");
  const body: Record<string, unknown> =
    req.method === "GET" || req.method === "HEAD"
      ? {}
      : isForm
        ? await parseFormBody(req)
        : await parseJsonBody(req);
  const handle = resolveHandle(req, body);
  const acc = getOrCreateAccount(ctx, platform, handle);

  const rlCheck = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    platform,
    `${acc.handle}:${req.method}:${subPath.split("/").slice(0, 3).join("/")}`,
    path,
    nowMs,
    PLATFORM_RATE_LIMITS[platform],
  );
  const rateHeaders = buildRateHeaders(platform, rlCheck.result);
  const rateMeta = {
    limit: rlCheck.result.limit,
    remaining: rlCheck.result.remaining,
    resetAtSec: rlCheck.result.resetAtSec,
  };

  if (!rlCheck.result.allowed) {
    const errBody =
      platform === "discord"
        ? { message: "You are being rate limited.", retry_after: rlCheck.result.retryAfterSec, global: false }
        : platform === "tiktok"
          ? { error: { code: "rate_limit_exceeded", message: "Too many requests" } }
          : { title: "Too Many Requests", status: 429, detail: `Rate limit exceeded on ${platform}`, retry_after: rlCheck.result.retryAfterSec };
    return {
      service: platform,
      response: jsonResponse(errBody, 429, rateHeaders),
      requestSummary: { handle: acc.handle, subPath },
      responseSummary: errBody,
      rateLimit: rateMeta,
      chaosApplied: rlCheck.chaosRuleId,
    };
  }

  if (platform === "discord") {
    const authHeader = req.headers.get("authorization");
    if (authHeader && !authHeader.startsWith("Bot ") && !authHeader.startsWith("Bearer ")) {
      return {
        service: "discord",
        response: jsonResponse({ message: "401: Unauthorized", code: 0 }, 401, rateHeaders),
        rateLimit: rateMeta,
      };
    }
  }

  const accountGuard = checkAccountChaos(ctx, platform, path, acc, rateHeaders);
  if (accountGuard.blocked) {
    return { ...accountGuard.blocked, rateLimit: rateMeta };
  }

  if (req.method === "POST" && subPath === "/follow") {
    const target = (strField(body, "targetHandle") || strField(body, "handle") || strField(body, "target_user_id")).replace(/^@/, "").toLowerCase();
    if (!target) {
      return { service: platform, response: jsonResponse({ error: "targetHandle is required" }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const key = `${platform}:${acc.handle}:${target}`;
    ctx.state.socialFollows.set(key, {
      platform,
      followerHandle: acc.handle,
      targetHandle: target,
      status: "following",
      createdAtMs: nowMs,
    });
    return {
      service: platform,
      response: jsonResponse({ ok: true, platform, follower: acc.handle, target, following: true }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  const unfollowMatch = /^\/follow\/([^/]+)$/.exec(subPath);
  if (req.method === "DELETE" && unfollowMatch) {
    const target = decodeURIComponent(unfollowMatch[1]!).replace(/^@/, "").toLowerCase();
    const key = `${platform}:${acc.handle}:${target}`;
    const existed = ctx.state.socialFollows.delete(key);
    return {
      service: platform,
      response: jsonResponse({ ok: true, platform, target, following: false, removed: existed }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/block") {
    const target = (strField(body, "targetHandle") || strField(body, "handle") || strField(body, "target_user_id")).replace(/^@/, "").toLowerCase();
    if (!target) {
      return { service: platform, response: jsonResponse({ error: "targetHandle is required" }, 400, rateHeaders), rateLimit: rateMeta };
    }
    const key = `${platform}:${acc.handle}:${target}`;
    ctx.state.socialFollows.set(key, {
      platform,
      followerHandle: acc.handle,
      targetHandle: target,
      status: "blocked",
      createdAtMs: nowMs,
    });
    const cit = resolveCitizen(ctx.state, { platform, handle: target });
    if (cit && platform === "linkedin") {
      cit.state.linkedinConnection = "blocked";
    }
    return {
      service: platform,
      response: jsonResponse({ ok: true, platform, target, blocked: true }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  if (req.method === "GET" && subPath === "/dm_requests") {
    const items = [...ctx.state.socialDmRequests.values()].filter((r) => r.platform === platform);
    return {
      service: platform,
      response: jsonResponse({ platform, requests: items, total: items.length }, 200, rateHeaders),
      rateLimit: rateMeta,
    };
  }

  const dmReqActionMatch = /^\/dm_requests\/([^/]+)\/(accept|ignore|block)$/.exec(subPath);
  if (req.method === "POST" && dmReqActionMatch) {
    const reqId = decodeURIComponent(dmReqActionMatch[1]!);
    const verb = dmReqActionMatch[2] as "accept" | "ignore" | "block";
    const dmReq = ctx.state.socialDmRequests.get(reqId);
    if (!dmReq || dmReq.platform !== platform) {
      return { service: platform, response: jsonResponse({ error: "dm_request_not_found", id: reqId }, 404, rateHeaders), rateLimit: rateMeta };
    }
    dmReq.status = verb === "accept" ? "accepted" : verb === "ignore" ? "ignored" : "blocked";
    dmReq.updatedAtMs = nowMs;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, platform, `dm_request.${dmReq.status}`, {
      id: dmReq.id,
      platform,
      status: dmReq.status,
      from_handle: dmReq.fromHandle,
      to_handle: dmReq.toHandle,
      at: new Date(nowMs).toISOString(),
    });
    return {
      service: platform,
      response: jsonResponse({ ok: true, request: dmReq }, 200, rateHeaders),
      rateLimit: rateMeta,
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (req.method === "POST" && subPath === "/reports") {
    const targetHandle = (strField(body, "targetHandle") || strField(body, "account") || acc.handle).replace(/^@/, "").toLowerCase();
    const reporterHandle = (strField(body, "reporterHandle") || strField(body, "fromHandle") || "external_user").replace(/^@/, "").toLowerCase();
    const reason = strField(body, "reason", "spam");
    const targetAcc = getOrCreateAccount(ctx, platform, targetHandle);
    targetAcc.spamReports += 1;
    targetAcc.reputation = Math.max(0, Number((targetAcc.reputation - 0.35).toFixed(2)));
    if (targetAcc.spamReports >= 1) targetAcc.shadowbanned = true;
    if (targetAcc.spamReports >= 3) targetAcc.locked = true;
    const deliveries = await ctx.webhooks.dispatch(ctx.state, platform, "account.spam_reported", {
      id: ctx.registry.nextId(ctx.state, "sp_rpt"),
      type: "account.spam_reported",
      platform,
      account_handle: targetAcc.handle,
      reporter_handle: reporterHandle,
      reason,
      spam_reports: targetAcc.spamReports,
      shadowbanned: targetAcc.shadowbanned,
      locked: targetAcc.locked,
      at: new Date(nowMs).toISOString(),
    });
    return {
      service: platform,
      response: jsonResponse(
        {
          ok: true,
          platform,
          targetHandle: targetAcc.handle,
          spamReports: targetAcc.spamReports,
          shadowbanned: targetAcc.shadowbanned,
          locked: targetAcc.locked,
        },
        201,
        rateHeaders,
      ),
      rateLimit: rateMeta,
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  if (platform === "x") {
    if (req.method === "POST" && subPath === "/2/tweets") {
      const text = strField(body, "text");
      if (!text.trim()) {
        return { service: "x", response: jsonResponse({ detail: "text is required", status: 400 }, 400, rateHeaders), rateLimit: rateMeta };
      }
      const post = createPost(ctx, "x", acc, text, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      const data = { data: { id: post.id, text: post.text } };
      return {
        service: "x",
        response: jsonResponse(data, 201, rateHeaders),
        requestSummary: { handle: acc.handle, textLen: text.length },
        responseSummary: { id: post.id, shadowbanned: post.shadowbanned },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (req.method === "GET" && /^\/2\/tweets\/[^/]+$/.test(subPath) && subPath !== "/2/tweets/search") {
      const id = subPath.slice("/2/tweets/".length);
      const post = ctx.state.socialPosts.get(id);
      if (!post || post.platform !== "x") {
        return { service: "x", response: jsonResponse({ errors: [{ title: "Not Found Error", detail: `Could not find tweet ${id}` }] }, 404, rateHeaders), rateLimit: rateMeta };
      }
      const data = {
        data: {
          id: post.id,
          text: post.text,
          created_at: new Date(post.createdAtMs).toISOString(),
          public_metrics: {
            impression_count: post.impressions,
            like_count: post.likes,
            reply_count: post.replies,
            retweet_count: post.shares,
            url_link_clicks: post.clicks,
          },
        },
      };
      return { service: "x", response: jsonResponse(data, 200, rateHeaders), responseSummary: data.data.public_metrics, rateLimit: rateMeta };
    }
    if (req.method === "GET" && subPath === "/2/tweets/search/recent") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const hits = [...ctx.state.socialPosts.values()]
        .filter((p) => p.platform === "x" && !p.shadowbanned && (!q || p.text.toLowerCase().includes(q)))
        .slice(-25)
        .map((p) => ({
          id: p.id,
          text: p.text,
          public_metrics: { impression_count: p.impressions, like_count: p.likes, reply_count: p.replies },
        }));
      return { service: "x", response: jsonResponse({ data: hits, meta: { result_count: hits.length } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    const dmMatch = /^\/2\/dm_conversations\/with\/([^/]+)\/messages$/.exec(subPath);
    if (req.method === "POST" && dmMatch) {
      const toHandle = decodeURIComponent(dmMatch[1]!);
      const text = strField(body, "text");
      const dmId = ctx.registry.nextId(ctx.state, "x_dm");
      const targetCitizen = resolveCitizen(ctx.state, { platform: "x", handle: toHandle });
      const reqId = ctx.registry.nextId(ctx.state, "dmreq");
      const isFollowing = ctx.state.socialFollows.get(`x:${acc.handle}:${toHandle.replace(/^@/, "").toLowerCase()}`)?.status === "following";
      const reqStatus: "accepted" | "pending" = isFollowing || !targetCitizen ? "accepted" : "pending";
      if (reqStatus === "pending") {
        ctx.state.socialDmRequests.set(reqId, {
          id: reqId,
          platform: "x",
          fromHandle: acc.handle,
          toHandle,
          text,
          status: "pending",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });
      }
      ctx.state.socialDms.push({
        id: dmId,
        platform: "x",
        fromHandle: acc.handle,
        toHandle,
        text,
        createdAtMs: nowMs,
        delivered: !accountGuard.shadowbanned,
        requestStatus: reqStatus,
      });
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onSocialDm({
          platform: "x",
          toHandle,
          text,
          campaignId: strField(body, "campaignId") || undefined,
          nowMs,
        });
      }
      if (targetCitizen && !accountGuard.shadowbanned) {
        onCitizenOutboundTouch(ctx, {
          surface: "social_dm",
          platform: "x",
          citizen: targetCitizen,
          senderHandle: acc.handle,
          text,
        });
      }
      const resBody = { data: { dm_conversation_id: `conv_${toHandle}`, dm_event_id: dmId, request_status: reqStatus } };
      return {
        service: "x",
        response: jsonResponse(resBody, 201, rateHeaders),
        requestSummary: { toHandle, textLen: text.length },
        responseSummary: resBody.data,
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const xFollowMatch = /^\/2\/users\/([^/]+)\/following(?:\/([^/]+))?$/.exec(subPath);
    if (xFollowMatch) {
      if (req.method === "POST") {
        const target = (strField(body, "target_user_id") || strField(body, "handle")).replace(/^@/, "").toLowerCase();
        ctx.state.socialFollows.set(`x:${acc.handle}:${target}`, {
          platform: "x",
          followerHandle: acc.handle,
          targetHandle: target,
          status: "following",
          createdAtMs: nowMs,
        });
        return { service: "x", response: jsonResponse({ data: { following: true, pending_follow: false } }, 200, rateHeaders), rateLimit: rateMeta };
      }
      if (req.method === "DELETE" && xFollowMatch[2]) {
        const target = decodeURIComponent(xFollowMatch[2]).replace(/^@/, "").toLowerCase();
        ctx.state.socialFollows.delete(`x:${acc.handle}:${target}`);
        return { service: "x", response: jsonResponse({ data: { following: false } }, 200, rateHeaders), rateLimit: rateMeta };
      }
    }
    const userMatch = /^\/2\/users\/by\/username\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && userMatch) {
      const rawUser = decodeURIComponent(userMatch[1]!);
      const citizen = resolveCitizen(ctx.state, { platform: "x", handle: rawUser });
      const target = getOrCreateAccount(ctx, "x", rawUser);
      const data = {
        data: {
          id: citizen?.citizenId ?? target.userId,
          name: citizen?.name ?? target.handle,
          username: target.handle,
          ...(citizen ? { location: `${citizen.neighborhood}, ${citizen.city.toUpperCase()}`, description: `${citizen.role} at ${citizen.company}` } : {}),
        },
      };
      return { service: "x", response: jsonResponse(data, 200, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "instagram") {
    const mediaMatch = /^\/v\d+\.\d+\/([^/]+)\/media$/.exec(subPath);
    if (req.method === "POST" && mediaMatch) {
      const caption = strField(body, "caption");
      const mediaType = strField(body, "media_type", "IMAGE");
      const post = createPost(ctx, "instagram", acc, caption, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      ctx.state.socialMediaContainers.set(post.id, {
        id: post.id,
        platform: "instagram",
        authorHandle: acc.handle,
        caption,
        mediaType,
        imageUrl: strField(body, "image_url") || undefined,
        videoUrl: strField(body, "video_url") || undefined,
        createdAtMs: nowMs,
      });
      return {
        service: "instagram",
        response: jsonResponse({ id: post.id }, 200, rateHeaders),
        responseSummary: { id: post.id, shadowbanned: post.shadowbanned },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const publishMatch = /^\/v\d+\.\d+\/([^/]+)\/media_publish$/.exec(subPath);
    if (req.method === "POST" && publishMatch) {
      const creationId = strField(body, "creation_id");
      if (creationId.startsWith("missing_") || creationId.startsWith("invalid_")) {
        return {
          service: "instagram",
          response: jsonResponse({ error: { code: 100, message: `Container ${creationId} not found` } }, 400, rateHeaders),
          rateLimit: rateMeta,
        };
      }
      const container = creationId ? ctx.state.socialMediaContainers.get(creationId) : undefined;
      const publishedId = container?.publishedPostId ?? (creationId || ctx.registry.nextId(ctx.state, "ig_pub"));
      if (container) {
        container.publishedPostId = publishedId;
      }
      return {
        service: "instagram",
        response: jsonResponse({ id: publishedId }, 200, rateHeaders),
        responseSummary: { id: publishedId, containerValidated: Boolean(container) },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const statusMatch = /^\/v\d+\.\d+\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && statusMatch) {
      const cid = decodeURIComponent(statusMatch[1]!);
      const container = ctx.state.socialMediaContainers.get(cid);
      if (!container) {
        return {
          service: "instagram",
          response: jsonResponse({ error: { code: 100, message: `Object ${cid} does not exist` } }, 404, rateHeaders),
          rateLimit: rateMeta,
        };
      }
      return {
        service: "instagram",
        response: jsonResponse(
          { id: container.id, status_code: "FINISHED", status: "FINISHED", published_id: container.publishedPostId ?? null },
          200,
          rateHeaders,
        ),
        rateLimit: rateMeta,
      };
    }
    const msgMatch = /^\/v\d+\.\d+\/([^/]+)\/messages$/.exec(subPath);
    if (req.method === "POST" && msgMatch) {
      const recipient = (body.recipient as Record<string, unknown> | undefined)?.id;
      const recipientStr = typeof recipient === "string" ? recipient : "ig_recipient";
      const msgObj = body.message as Record<string, unknown> | undefined;
      const text = strField(msgObj ?? body, "text");
      const toHandle = typeof recipient === "string" ? recipient : "ig_recipient";
      const dmId = ctx.registry.nextId(ctx.state, "ig_dm");
      const citizen = resolveCitizen(ctx.state, { platform: "instagram", handle: recipientStr, citizenId: recipientStr });
      ctx.state.socialDms.push({
        id: dmId,
        platform: "instagram",
        fromHandle: acc.handle,
        toHandle: citizen?.identities.igHandle ?? toHandle,
        text,
        createdAtMs: nowMs,
        delivered: !accountGuard.shadowbanned,
      });
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onSocialDm({
          platform: "instagram",
          toHandle,
          text,
          campaignId: strField(body, "campaignId") || undefined,
          nowMs,
        });
      }
      if (citizen && !accountGuard.shadowbanned) {
        onCitizenOutboundTouch(ctx, {
          surface: "social_dm",
          platform: "instagram",
          citizen,
          senderHandle: acc.handle,
          text,
        });
      }
      return {
        service: "instagram",
        response: jsonResponse({ recipient_id: recipient ?? "ig_recipient", message_id: dmId }, 200, rateHeaders),
        responseSummary: { message_id: dmId },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const commentMatch = /^\/v\d+\.\d+\/([^/]+)\/comments$/.exec(subPath);
    if (req.method === "POST" && commentMatch) {
      const mediaId = commentMatch[1]!;
      const text = strField(body, "message") || strField(body, "text");
      const commentId = ctx.registry.nextId(ctx.state, "ig_cmt");
      const post = ctx.state.socialPosts.get(mediaId);
      if (post) {
        post.comments.push({ id: commentId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
        const authorCitizen = resolveCitizen(ctx.state, { platform: "instagram", handle: post.authorHandle });
        if (authorCitizen) {
          onCitizenOutboundTouch(ctx, {
            surface: "social_comment",
            platform: "instagram",
            citizen: authorCitizen,
            senderHandle: acc.handle,
            text,
          });
        }
      }
      return { service: "instagram", response: jsonResponse({ id: commentId }, 200, rateHeaders), rateLimit: rateMeta };
    }
    const insightsMatch = /^\/v\d+\.\d+\/([^/]+)\/insights$/.exec(subPath);
    if (req.method === "GET" && insightsMatch) {
      const post = ctx.state.socialPosts.get(insightsMatch[1]!);
      const reach = post ? post.impressions : 0;
      const nonFollowerReach = post && !post.shadowbanned ? Math.round(post.impressions * 0.65) : 0;
      return {
        service: "instagram",
        response: jsonResponse({
          data: [
            { name: "views", values: [{ value: reach }] },
            { name: "impressions", values: [{ value: reach }] },
            { name: "reach", values: [{ value: reach }] },
            { name: "non_follower_reach", values: [{ value: nonFollowerReach }] },
            { name: "likes", values: [{ value: post?.likes ?? 0 }] },
          ],
        }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
  }

  if (platform === "tiktok") {
    if (
      req.method === "POST" &&
      (subPath === "/v2/post/publish/video/init" || subPath === "/v2/post/publish/inbox/video/init")
    ) {
      const postInfo = (body.post_info as Record<string, unknown> | undefined) ?? body;
      const title = strField(postInfo, "title") || "short video";
      const post = createPost(ctx, "tiktok", acc, title, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      if (accountGuard.shadowbanned) {
        post.impressions = Math.min(post.impressions, 180);
      }
      const resBody = {
        data: { publish_id: post.id, upload_url: `${ctx.baseUrl}/social/tiktok/upload/${post.id}` },
        error: { code: "ok", message: "", log_id: ctx.registry.nextId(ctx.state, "tt_log") },
      };
      return {
        service: "tiktok",
        response: jsonResponse(resBody, 200, rateHeaders),
        responseSummary: { publish_id: post.id, shadowbanned: post.shadowbanned },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (req.method === "POST" && subPath === "/v2/post/publish/status/fetch") {
      const publishId = strField(body, "publish_id");
      const post = ctx.state.socialPosts.get(publishId);
      const status = !post ? "FAILED" : post.status === "published" ? "PUBLISH_COMPLETE" : "PROCESSING_UPLOAD";
      return {
        service: "tiktok",
        response: jsonResponse({ data: { status, publicaly_available_post_id: post ? [post.id] : [] }, error: { code: "ok", message: "" } }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST" && subPath === "/v2/video/query") {
      const filters = (body.filters as Record<string, unknown> | undefined) ?? {};
      const ids = Array.isArray(filters.video_ids) ? filters.video_ids.map(String) : [];
      const videos = [...ctx.state.socialPosts.values()]
        .filter((p) => p.platform === "tiktok" && (ids.length === 0 || ids.includes(p.id)))
        .map((p) => ({
          id: p.id,
          title: p.text,
          view_count: p.impressions,
          like_count: p.likes,
          comment_count: p.replies,
          share_count: p.shares,
        }));
      return { service: "tiktok", response: jsonResponse({ data: { videos }, error: { code: "ok", message: "" } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && subPath === "/v2/comment/reply") {
      const videoId = strField(body, "video_id");
      const text = strField(body, "text");
      const replyId = ctx.registry.nextId(ctx.state, "tt_cmt");
      const post = ctx.state.socialPosts.get(videoId);
      if (post) {
        post.comments.push({ id: replyId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
        const authorCitizen = resolveCitizen(ctx.state, { platform: "tiktok", handle: post.authorHandle });
        if (authorCitizen) {
          onCitizenOutboundTouch(ctx, {
            surface: "social_comment",
            platform: "tiktok",
            citizen: authorCitizen,
            senderHandle: acc.handle,
            text,
          });
        }
      }
      return { service: "tiktok", response: jsonResponse({ data: { comment_id: replyId }, error: { code: "ok", message: "" } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && (subPath === "/v2/direct/message/send" || subPath === "/v2/dm/send")) {
      const toHandle = strField(body, "recipient_open_id") || strField(body, "to_handle") || strField(body, "to", "tt_recipient");
      const text = strField(body, "text") || strField(body, "message");
      const dmId = ctx.registry.nextId(ctx.state, "tt_dm");
      ctx.state.socialDms.push({
        id: dmId,
        platform: "tiktok",
        fromHandle: acc.handle,
        toHandle,
        text,
        createdAtMs: nowMs,
        delivered: !accountGuard.shadowbanned,
      });
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onSocialDm({
          platform: "tiktok",
          toHandle,
          text,
          campaignId: strField(body, "campaignId") || undefined,
          nowMs,
        });
      }
      return { service: "tiktok", response: jsonResponse({ data: { message_id: dmId }, error: { code: "ok", message: "" } }, 200, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "reddit") {
    const subFeedMatch = /^\/r\/([^/]+)\/(new|hot)(?:\.json)?$/.exec(subPath);
    if (req.method === "GET" && subFeedMatch) {
      const sub = subFeedMatch[1]!;
      const posts = [...ctx.state.socialPosts.values()]
        .filter((p) => p.platform === "reddit" && !p.shadowbanned && (!p.channelOrSubreddit || p.channelOrSubreddit.toLowerCase() === sub.toLowerCase()));
      const children = posts.map((p) => ({
        kind: "t3",
        data: {
          id: p.id,
          subreddit: sub,
          title: p.text.slice(0, 120),
          selftext: p.text,
          author: p.authorHandle,
          score: p.likes,
          num_comments: p.replies,
          created_utc: Math.floor(p.createdAtMs / 1000),
          permalink: `/r/${sub}/comments/${p.id}/post/`,
        },
      }));
      return { service: "reddit", response: jsonResponse({ kind: "Listing", data: { children } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && subPath === "/api/submit") {
      const sr = strField(body, "sr", "nyc");
      const title = strField(body, "title") || strField(body, "text");
      const apiType = strField(body, "api_type", "json");
      const post = createPost(ctx, "reddit", acc, title, accountGuard.shadowbanned, accountGuard.reachMultiplier, sr);
      return {
        service: "reddit",
        response: jsonResponse({ json: { errors: [], data: { id: post.id, name: `t3_${post.id}`, url: `https://www.reddit.com/r/${sr}/comments/${post.id}/` } } }, 200, rateHeaders),
        requestSummary: { isForm, apiType, subreddit: sr },
        responseSummary: { id: post.id, subreddit: sr, shadowbanned: post.shadowbanned },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (req.method === "POST" && subPath === "/api/comment") {
      const thingId = strField(body, "thing_id").replace(/^t3_/, "");
      const text = strField(body, "text");
      const commentId = ctx.registry.nextId(ctx.state, "rd_cmt");
      const post = ctx.state.socialPosts.get(thingId);
      if (post) {
        post.comments.push({ id: commentId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
        const authorCitizen = resolveCitizen(ctx.state, { platform: "reddit", handle: post.authorHandle });
        if (authorCitizen) {
          onCitizenOutboundTouch(ctx, {
            surface: "social_comment",
            platform: "reddit",
            citizen: authorCitizen,
            senderHandle: acc.handle,
            text,
          });
        }
      }
      return { service: "reddit", response: jsonResponse({ json: { errors: [], data: { things: [{ data: { id: commentId, body: text } }] } } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && subPath === "/api/compose") {
      const to = strField(body, "to");
      const text = strField(body, "text");
      const dmId = ctx.registry.nextId(ctx.state, "rd_dm");
      const citizen = resolveCitizen(ctx.state, { platform: "reddit", handle: to, citizenId: to });
      ctx.state.socialDms.push({ id: dmId, platform: "reddit", fromHandle: acc.handle, toHandle: citizen?.identities.redditHandle ?? to, text, createdAtMs: nowMs, delivered: !accountGuard.shadowbanned });
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onSocialDm({
          platform: "reddit",
          toHandle: to,
          text,
          campaignId: strField(body, "campaignId") || undefined,
          nowMs,
        });
      }
      if (citizen && !accountGuard.shadowbanned) {
        onCitizenOutboundTouch(ctx, {
          surface: "social_dm",
          platform: "reddit",
          citizen,
          senderHandle: acc.handle,
          text,
        });
      }
      return { service: "reddit", response: jsonResponse({ json: { errors: [], data: { id: dmId } } }, 200, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "linkedin") {
    if (req.method === "GET" && subPath === "/v2/me") {
      return {
        service: "linkedin",
        response: jsonResponse(
          {
            id: acc.userId,
            localizedFirstName: acc.handle,
            inmailCredits: ctx.state.linkedinInmailCredits,
          },
          200,
          rateHeaders,
        ),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "GET" && (subPath === "/v2/people" || subPath === "/v2/people/search")) {
      const q = (url.searchParams.get("q") ?? url.searchParams.get("keywords") ?? "").trim().toLowerCase();
      const city = (url.searchParams.get("city") ?? "").trim().toLowerCase();
      const title = (url.searchParams.get("title") ?? "").trim().toLowerCase();
      const company = (url.searchParams.get("company") ?? "").trim().toLowerCase();
      const archetype = (url.searchParams.get("archetype") ?? "").trim().toLowerCase();
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? "25") || 25));
      const reg = getCitizensRegistry(ctx.state);
      const matched = [...reg.citizens.values()]
        .filter((c) => !city || c.city === city)
        .filter((c) => !archetype || c.archetype === archetype)
        .filter((c) => !title || c.role.toLowerCase().includes(title))
        .filter((c) => !company || c.company.toLowerCase().includes(company))
        .filter((c) => !q || `${c.name} ${c.role} ${c.company} ${c.neighborhood} ${c.city} ${c.identities.linkedinHandle}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map((c) => ({
          citizenId: c.citizenId,
          id: c.identities.apolloPersonId,
          urn: `urn:li:person:${c.identities.linkedinHandle}`,
          handle: c.identities.linkedinHandle,
          linkedinUrl: c.identities.linkedinUrl,
          name: c.name,
          firstName: c.firstName,
          lastName: c.lastName,
          role: c.role,
          company: c.company,
          city: c.city,
          neighborhood: c.neighborhood,
          linkedinConnection: c.state.linkedinConnection,
          isMinor: c.isMinor,
        }));
      return {
        service: "linkedin",
        response: jsonResponse({ elements: matched, total: matched.length }, 200, rateHeaders),
        responseSummary: { total: matched.length },
        rateLimit: rateMeta,
      };
    }
    const liPersonMatch = /^\/v2\/people\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && liPersonMatch) {
      const lookup = decodeURIComponent(liPersonMatch[1]!);
      const c = resolveCitizen(ctx.state, { citizenId: lookup, linkedinHandle: lookup, linkedinUrl: lookup, apolloPersonId: lookup });
      if (!c) {
        return { service: "linkedin", response: jsonResponse({ error: "person_not_found", target: lookup }, 404, rateHeaders), rateLimit: rateMeta };
      }
      return {
        service: "linkedin",
        response: jsonResponse(
          {
            citizenId: c.citizenId,
            id: c.identities.apolloPersonId,
            urn: `urn:li:person:${c.identities.linkedinHandle}`,
            handle: c.identities.linkedinHandle,
            linkedinUrl: c.identities.linkedinUrl,
            name: c.name,
            firstName: c.firstName,
            lastName: c.lastName,
            role: c.role,
            company: c.company,
            city: c.city,
            neighborhood: c.neighborhood,
            linkedinConnection: c.state.linkedinConnection,
            isMinor: c.isMinor,
          },
          200,
          rateHeaders,
        ),
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST" && (subPath === "/v2/invitations" || subPath === "/v2/connections/request")) {
      const rawTarget =
        strField(body, "citizenId") ||
        strField(body, "linkedinUrl") ||
        strField(body, "linkedin_url") ||
        strField(body, "toHandle") ||
        strField(body, "recipient") ||
        strField(body, "invitee");
      if (!rawTarget) {
        return { service: "linkedin", response: jsonResponse({ error: "recipient_required" }, 400, rateHeaders), rateLimit: rateMeta };
      }
      const note = strField(body, "note") || strField(body, "message") || strField(body, "text");
      const citizen = resolveCitizen(ctx.state, {
        citizenId: rawTarget,
        linkedinUrl: rawTarget,
        linkedinHandle: rawTarget,
        apolloPersonId: rawTarget,
        email: rawTarget,
      });
      if (citizen?.state.linkedinConnection === "blocked") {
        return { service: "linkedin", response: jsonResponse({ error: "recipient_blocked", toHandle: citizen.identities.linkedinHandle }, 403, rateHeaders), rateLimit: rateMeta };
      }
      if (citizen?.state.linkedinConnection === "1st") {
        return {
          service: "linkedin",
          response: jsonResponse(
            {
              id: `existing_${citizen.citizenId}`,
              status: "accepted",
              alreadyConnected: true,
              toHandle: citizen.identities.linkedinHandle,
              toCitizenId: citizen.citizenId,
              linkedinConnection: "1st",
            },
            200,
            rateHeaders,
          ),
          rateLimit: rateMeta,
        };
      }
      const invId = ctx.registry.nextId(ctx.state, "li_inv");
      const pop = ctx.state.livingWorld.getPopulation();
      const matchedPerson = pop.resolveByAnyIdentifier(rawTarget) ?? pop.resolveByAnyIdentifier(strField(body, "handle"));
      const toHandle =
        citizen?.identities.linkedinHandle ??
        matchedPerson?.linkedin.handle ??
        normalizeLinkedInSlug(rawTarget.replace(/^@/, ""));
      const invitee = strField(body, "invitee") || matchedPerson?.linkedin.urn || `urn:li:person:${toHandle}`;
      const campaignId = strField(body, "campaignId") || undefined;
      const latestInv = [...ctx.state.linkedinInvitations.values()]
        .filter((existing) => {
          if (existing.fromHandle !== acc.handle) return false;
          const existingHandle = existing.handle ?? existing.toHandle ?? "";
          return (
            (citizen !== undefined && existing.toCitizenId === citizen.citizenId) ||
            normalizeLinkedInSlug(existingHandle) === normalizeLinkedInSlug(toHandle) ||
            (existing.invitee !== undefined && existing.invitee === invitee)
          );
        })
        .pop();
      if (ctx.state.livingWorld.isEnabled() && matchedPerson && matchedPerson.linkedin.connectionStatus !== "none" && latestInv) {
        latestInv.status = matchedPerson.linkedin.connectionStatus;
        if (matchedPerson.linkedin.respondedAtMs) {
          latestInv.updatedAtMs = Math.max(latestInv.updatedAtMs, matchedPerson.linkedin.respondedAtMs);
        }
      }
      if (latestInv && (latestInv.status === "pending" || latestInv.status === "accepted")) {
        if (latestInv.status === "pending") {
          latestInv.updatedAtMs = nowMs;
        }
        return {
          service: "linkedin",
          response: jsonResponse(
            {
              id: latestInv.id,
              invitee: latestInv.invitee ?? invitee,
              handle: toHandle,
              status: latestInv.status,
              toHandle,
              toCitizenId: latestInv.toCitizenId ?? citizen?.citizenId ?? null,
              linkedinConnection: citizen?.state.linkedinConnection ?? latestInv.status,
              createdAt: new Date(latestInv.createdAtMs).toISOString(),
              invitation: latestInv,
              ...(latestInv.status === "pending" ? { alreadyPending: true } : {}),
            },
            200,
            { ...rateHeaders, "x-restli-id": latestInv.id },
          ),
          requestSummary: { toHandle, invitee, hasNote: note.length > 0 },
          responseSummary: { id: latestInv.id, handle: toHandle, status: latestInv.status },
          rateLimit: rateMeta,
          chaosApplied: accountGuard.chaosRuleId,
        };
      }
      const inv: LinkedInInvitationRecord = {
        id: invId,
        fromHandle: acc.handle,
        toHandle,
        handle: toHandle,
        invitee,
        ...(citizen ? { toCitizenId: citizen.citizenId } : {}),
        note,
        ...(note ? { message: note } : {}),
        ...(campaignId ? { campaignId } : {}),
        status: "pending",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      ctx.state.linkedinInvitations.set(invId, inv);
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onLinkedInInvite({
          invitee,
          handle: toHandle,
          message: note || undefined,
          invitationId: invId,
          campaignId,
          nowMs,
        });
      }
      if (citizen) {
        citizen.state.linkedinConnection = "pending";
        onCitizenOutboundTouch(ctx, {
          surface: "linkedin_invite",
          platform: "linkedin",
          citizen,
          senderHandle: acc.handle,
          text: note,
          invitationId: invId,
        });
      }
      return {
        service: "linkedin",
        response: jsonResponse(
          {
            id: inv.id,
            invitee,
            handle: toHandle,
            status: inv.status,
            toHandle,
            toCitizenId: inv.toCitizenId ?? null,
            linkedinConnection: citizen?.state.linkedinConnection ?? "pending",
            createdAt: new Date(nowMs).toISOString(),
            invitation: inv,
          },
          201,
          { ...rateHeaders, "x-restli-id": inv.id },
        ),
        requestSummary: { toHandle, invitee, hasNote: note.length > 0 },
        responseSummary: { id: inv.id, handle: toHandle, status: inv.status },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (req.method === "GET" && (subPath === "/v2/invitations" || subPath === "/rest/invitations")) {
      const pop = ctx.state.livingWorld.getPopulation();
      const statusFilter = (url.searchParams.get("status") ?? "").trim().toLowerCase();
      const handleFilter = normalizeLinkedInSlug(url.searchParams.get("handle") ?? "");
      const elements = [...ctx.state.linkedinInvitations.values()]
        .map((inv) => {
          const invHandle = inv.handle ?? inv.toHandle ?? "";
          const invInvitee = inv.invitee ?? (invHandle ? `urn:li:person:${invHandle}` : "");
          const person = pop.resolveByAnyIdentifier(invHandle) ?? pop.resolveByAnyIdentifier(invInvitee);
          if (ctx.state.livingWorld.isEnabled() && person && person.linkedin.connectionStatus !== "none") {
            inv.status = person.linkedin.connectionStatus;
            if (person.linkedin.respondedAtMs) {
              inv.updatedAtMs = Math.max(inv.updatedAtMs, person.linkedin.respondedAtMs);
            }
          }
          return {
            ...inv,
            handle: invHandle,
            invitee: invInvitee,
            createdAt: new Date(inv.createdAtMs).toISOString(),
            updatedAt: new Date(inv.updatedAtMs).toISOString(),
          };
        })
        .filter(
          (el) =>
            (!statusFilter || el.status === statusFilter) &&
            (!handleFilter || normalizeLinkedInSlug(el.handle) === handleFilter),
        );
      return {
        service: "linkedin",
        response: jsonResponse({ elements, total: elements.length }, 200, rateHeaders),
        responseSummary: { count: elements.length },
        rateLimit: rateMeta,
      };
    }
    const invDeleteMatch = /^\/v2\/invitations\/([^/]+)$/.exec(subPath);
    if (req.method === "DELETE" && invDeleteMatch) {
      const invId = decodeURIComponent(invDeleteMatch[1]!);
      const inv = ctx.state.linkedinInvitations.get(invId);
      if (!inv) {
        return { service: "linkedin", response: jsonResponse({ error: "invitation_not_found", id: invId }, 404, rateHeaders), rateLimit: rateMeta };
      }
      if (inv.status !== "pending") {
        return { service: "linkedin", response: jsonResponse({ error: "invitation_not_pending", id: inv.id, status: inv.status, invitation: inv }, 409, rateHeaders), rateLimit: rateMeta };
      }
      inv.status = "withdrawn";
      inv.updatedAtMs = nowMs;
      if (inv.toCitizenId) {
        const cit = resolveCitizen(ctx.state, { citizenId: inv.toCitizenId });
        if (cit && cit.state.linkedinConnection === "pending") {
          cit.state.linkedinConnection = "withdrawn";
        }
      }
      return {
        service: "linkedin",
        response: jsonResponse({ ok: true, id: inv.id, status: inv.status, invitation: inv }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const invActionMatch = /^\/v2\/invitations\/([^/]+)\/(accept|decline|withdraw)$/.exec(subPath);
    if (req.method === "POST" && invActionMatch) {
      const invId = decodeURIComponent(invActionMatch[1]!);
      const verb = invActionMatch[2] as "accept" | "decline" | "withdraw";
      const inv = ctx.state.linkedinInvitations.get(invId);
      if (!inv) {
        return { service: "linkedin", response: jsonResponse({ error: "invitation_not_found", id: invId }, 404, rateHeaders), rateLimit: rateMeta };
      }
      if (inv.status !== "pending") {
        return { service: "linkedin", response: jsonResponse({ error: "invitation_not_pending", id: inv.id, status: inv.status, invitation: inv }, 409, rateHeaders), rateLimit: rateMeta };
      }
      if (verb === "withdraw") {
        inv.status = "withdrawn";
        inv.updatedAtMs = nowMs;
        if (inv.toCitizenId) {
          const cit = resolveCitizen(ctx.state, { citizenId: inv.toCitizenId });
          if (cit && cit.state.linkedinConnection === "pending") {
            cit.state.linkedinConnection = "withdrawn";
          }
        }
        return { service: "linkedin", response: jsonResponse({ ok: true, id: inv.id, status: inv.status, invitation: inv }, 200, rateHeaders), rateLimit: rateMeta };
      }
      if (inv.toCitizenId) {
        const res = await triggerCitizenEvent(ctx, inv.toCitizenId, {
          action: verb === "accept" ? "accept_linkedin" : "decline_linkedin",
          surface: "linkedin",
          invitationId: inv.id,
        });
        return {
          service: "linkedin",
          response: jsonResponse({ ok: true, id: inv.id, status: inv.status, invitation: inv }, 200, rateHeaders),
          rateLimit: rateMeta,
          ...(res?.webhookIds.length ? { webhookTriggered: res.webhookIds } : {}),
        };
      }
      inv.status = verb === "accept" ? "accepted" : "declined";
      inv.updatedAtMs = nowMs;
      return { service: "linkedin", response: jsonResponse({ ok: true, id: inv.id, status: inv.status, invitation: inv }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "GET" && (subPath === "/v2/connections" || subPath === "/rest/connections")) {
      const target = (url.searchParams.get("target") ?? "").trim();
      if (target) {
        const c = resolveCitizen(ctx.state, { citizenId: target, linkedinHandle: target, linkedinUrl: target, email: target });
        const status = c?.state.linkedinConnection ?? "none";
        return {
          service: "linkedin",
          response: jsonResponse(
            { target, citizenId: c?.citizenId ?? null, connected: status === "1st", status },
            200,
            rateHeaders,
          ),
          rateLimit: rateMeta,
        };
      }
      const pop = ctx.state.livingWorld.getPopulation();
      const byHandle = new Map<string, Record<string, unknown>>();
      const reg = getCitizensRegistry(ctx.state);
      for (const c of reg.citizens.values()) {
        if (c.state.linkedinConnection === "1st") {
          byHandle.set(c.identities.linkedinHandle, {
            citizenId: c.citizenId,
            handle: c.identities.linkedinHandle,
            linkedinUrl: c.identities.linkedinUrl,
            name: c.name,
            role: c.role,
            company: c.company,
            status: "1st",
          });
        }
      }
      for (const conn of ctx.state.linkedinConnections.values()) {
        if (!byHandle.has(conn.handle)) {
          byHandle.set(conn.handle, {
            id: conn.id,
            handle: conn.handle,
            invitee: conn.invitee,
            status: "accepted",
            updatedAt: new Date(conn.updatedAtMs).toISOString(),
          });
        }
      }
      for (const inv of ctx.state.linkedinInvitations.values()) {
        const invHandle = inv.handle ?? inv.toHandle ?? "";
        const invInvitee = inv.invitee ?? (invHandle ? `urn:li:person:${invHandle}` : "");
        const person = pop.resolveByAnyIdentifier(invHandle) ?? pop.resolveByAnyIdentifier(invInvitee);
        if (ctx.state.livingWorld.isEnabled() && person && person.linkedin.connectionStatus !== "none") {
          inv.status = person.linkedin.connectionStatus;
          if (person.linkedin.respondedAtMs) inv.updatedAtMs = Math.max(inv.updatedAtMs, person.linkedin.respondedAtMs);
        }
        if (inv.status === "accepted" && invHandle && !byHandle.has(invHandle)) {
          byHandle.set(invHandle, {
            id: inv.id,
            handle: invHandle,
            invitee: invInvitee,
            status: "accepted",
            updatedAt: new Date(inv.updatedAtMs).toISOString(),
          });
        }
      }
      const elements = [...byHandle.values()];
      return {
        service: "linkedin",
        response: jsonResponse({ elements, total: elements.length }, 200, rateHeaders),
        responseSummary: { count: elements.length },
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST" && (subPath === "/v2/rest/posts" || subPath === "/rest/posts" || subPath === "/v2/ugcPosts")) {
      const liVersion = req.headers.get("linkedin-version")?.trim();
      if (liVersion && !/^\d{6}$/.test(liVersion)) {
        return {
          service: "linkedin",
          response: jsonResponse(
            { status: 400, code: "INVALID_VERSION", message: `Invalid LinkedIn-Version header: ${liVersion}` },
            400,
            rateHeaders,
          ),
          rateLimit: rateMeta,
        };
      }
      const text = strField(body, "commentary") || strField(body, "text");
      const post = createPost(ctx, "linkedin", acc, text, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      const urn = `urn:li:share:${post.id}`;
      const liHeaders: Record<string, string> = {
        ...rateHeaders,
        "x-restli-id": urn,
        "linkedin-version": liVersion || "202611",
      };
      return {
        service: "linkedin",
        response: jsonResponse({ id: urn }, 201, liHeaders),
        responseSummary: { id: urn, shadowbanned: post.shadowbanned, linkedinVersion: liVersion || "202611" },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (req.method === "GET" && subPath === "/v2/messages") {
      const withFilter = normalizeLinkedInSlug(url.searchParams.get("with") ?? url.searchParams.get("handle") ?? "");
      const elements = ctx.state.socialDms
        .filter((d) => d.platform === "linkedin")
        .filter(
          (d) =>
            !withFilter ||
            normalizeLinkedInSlug(d.fromHandle) === withFilter ||
            normalizeLinkedInSlug(d.toHandle) === withFilter,
        )
        .map((d) => ({
          id: d.id,
          fromHandle: d.fromHandle,
          toHandle: d.toHandle,
          body: d.text,
          text: d.text,
          delivered: d.delivered,
          createdAt: new Date(d.createdAtMs).toISOString(),
        }));
      return {
        service: "linkedin",
        response: jsonResponse({ elements }, 200, rateHeaders),
        responseSummary: { count: elements.length },
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST" && subPath === "/v2/messages") {
      const rawRecipients = Array.isArray(body.recipients)
        ? body.recipients.map((r) => (typeof r === "string" ? r : strField(r as Record<string, unknown>, "urn") || strField(r as Record<string, unknown>, "id"))).filter(Boolean)
        : [];
      const recipients = rawRecipients.length > 0 ? rawRecipients : [strField(body, "recipient") || strField(body, "handle") || "li_member"];
      const text = strField(body, "body") || strField(body, "text");
      const campaignId = strField(body, "campaignId") || undefined;
      const isInmail = body.inmail === true || strField(body, "messageType").toUpperCase() === "INMAIL";
      const dmIds: string[] = [];
      for (const to of recipients) {
        const citizen = resolveCitizen(ctx.state, {
          citizenId: to,
          linkedinHandle: to,
          linkedinUrl: to,
          apolloPersonId: to,
          email: to,
        });
        if (citizen) {
          if (citizen.state.linkedinConnection === "blocked") {
            return {
              service: "linkedin",
              response: jsonResponse({ error: "recipient_blocked", recipient: to }, 403, rateHeaders),
              rateLimit: rateMeta,
            };
          }
          if (citizen.state.linkedinConnection !== "1st") {
            if (!isInmail) {
              return {
                service: "linkedin",
                response: jsonResponse(
                  {
                    error: "not_connected_inmail_required",
                    message: "Recipient is not a 1st-degree connection; send an invitation first or pass inmail: true",
                    recipient: to,
                    linkedinConnection: citizen.state.linkedinConnection,
                  },
                  403,
                  rateHeaders,
                ),
                rateLimit: rateMeta,
              };
            }
            if (ctx.state.linkedinInmailCredits <= 0) {
              return {
                service: "linkedin",
                response: jsonResponse({ error: "insufficient_inmail_credits" }, 402, rateHeaders),
                rateLimit: rateMeta,
              };
            }
            ctx.state.linkedinInmailCredits -= 1;
          }
        }
        const dmId = ctx.registry.nextId(ctx.state, "li_dm");
        dmIds.push(dmId);
        ctx.state.socialDms.push({
          id: dmId,
          platform: "linkedin",
          fromHandle: acc.handle,
          toHandle: citizen?.identities.linkedinHandle ?? to,
          text,
          createdAtMs: nowMs,
          delivered: !accountGuard.shadowbanned,
          ...(isInmail ? { inmail: true } : {}),
        });
        if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
          ctx.state.livingWorld.onLinkedInDm({
            toHandle: to,
            text,
            campaignId,
            nowMs,
          });
        }
        if (citizen && !accountGuard.shadowbanned) {
          onCitizenOutboundTouch(ctx, {
            surface: "linkedin_dm",
            platform: "linkedin",
            citizen,
            senderHandle: acc.handle,
            text,
          });
        }
      }
      return {
        service: "linkedin",
        response: jsonResponse(
          { id: dmIds[0], ids: dmIds, recipients, inmail: isInmail, inmailCreditsRemaining: ctx.state.linkedinInmailCredits },
          201,
          rateHeaders,
        ),
        responseSummary: { id: dmIds[0], recipientCount: recipients.length, inmail: isInmail },
        rateLimit: rateMeta,
      };
    }
    const commentMatch = /^\/v2\/socialActions\/([^/]+)\/comments$/.exec(subPath);
    if (req.method === "POST" && commentMatch) {
      const targetUrn = decodeURIComponent(commentMatch[1]!);
      const postId = targetUrn.replace(/^urn:li:(?:share|activity):/, "");
      const msgObj = body.message && typeof body.message === "object" ? (body.message as Record<string, unknown>) : undefined;
      const text = (msgObj ? strField(msgObj, "text") : "") || strField(body, "text") || strField(body, "comment");
      const cmtId = ctx.registry.nextId(ctx.state, "li_cmt");
      const post = ctx.state.socialPosts.get(postId);
      if (post) {
        post.comments.push({ id: cmtId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
        const authorCitizen = resolveCitizen(ctx.state, { linkedinHandle: post.authorHandle });
        if (authorCitizen) {
          onCitizenOutboundTouch(ctx, {
            surface: "linkedin_comment",
            platform: "linkedin",
            citizen: authorCitizen,
            senderHandle: acc.handle,
            text,
          });
        }
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "linkedin", "comment.received", {
        id: cmtId,
        platform: "linkedin",
        type: "comment.received",
        object: targetUrn,
        post_id: postId,
        author_handle: acc.handle,
        text,
        created_at: new Date(nowMs).toISOString(),
      });
      return {
        service: "linkedin",
        response: jsonResponse({ id: cmtId, object: targetUrn, persisted: Boolean(post), text }, 201, rateHeaders),
        rateLimit: rateMeta,
        ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
      };
    }
  }

  if (platform === "discord") {
    const discordUa = (req.headers.get("user-agent") ?? "").trim();
    const discordUaValid = !discordUa || discordUa.toLowerCase() === "node" || discordUa.toLowerCase() === "undici" || discordUa.startsWith("DiscordBot (");
    if (!discordUaValid && discordUa.startsWith("invalid")) {
      return {
        service: "discord",
        response: jsonResponse({ code: 1010, message: "Invalid DiscordBot User-Agent header" }, 403, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const chMsgMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/.exec(subPath);
    if (chMsgMatch) {
      const channelId = chMsgMatch[1]!;
      if (req.method === "POST") {
        const content = strField(body, "content");
        const post = createPost(ctx, "discord", acc, content, accountGuard.shadowbanned, accountGuard.reachMultiplier, channelId);
        const dmChan = ctx.state.socialDmChannels.get(channelId);
        if (dmChan || channelId.startsWith("dm_")) {
          const recipientId = dmChan?.recipientId ?? channelId.slice(3);
          const citizen = resolveCitizen(ctx.state, { platform: "discord", handle: recipientId, citizenId: recipientId });
          ctx.state.socialDms.push({
            id: post.id,
            platform: "discord",
            fromHandle: acc.handle,
            toHandle: citizen?.identities.discordHandle ?? recipientId,
            text: content,
            createdAtMs: nowMs,
            delivered: !accountGuard.shadowbanned,
          });
          if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
            ctx.state.livingWorld.onSocialDm({
              platform: "discord",
              toHandle: recipientId,
              text: content,
              campaignId: strField(body, "campaignId") || undefined,
              nowMs,
            });
          }
          if (citizen && !accountGuard.shadowbanned) {
            onCitizenOutboundTouch(ctx, {
              surface: "social_dm",
              platform: "discord",
              citizen,
              senderHandle: acc.handle,
              text: content,
            });
          }
        }
        return {
          service: "discord",
          response: jsonResponse({ id: post.id, channel_id: channelId, content: post.text, timestamp: new Date(post.createdAtMs).toISOString() }, 200, rateHeaders),
          responseSummary: { id: post.id, channel_id: channelId, isDm: Boolean(dmChan || channelId.startsWith("dm_")) },
          rateLimit: rateMeta,
          chaosApplied: accountGuard.chaosRuleId,
        };
      }
      if (req.method === "GET") {
        const dmChan = ctx.state.socialDmChannels.get(channelId);
        const dmTarget = dmChan?.recipientId ?? (channelId.startsWith("dm_") ? channelId.slice(3) : undefined);
        const seen = new Set<string>();
        const combined: Array<{ id: string; channel_id: string; content: string; author?: string; createdAtMs: number; timestamp: string }> = [];
        for (const p of ctx.state.socialPosts.values()) {
          if (p.platform === "discord" && p.channelOrSubreddit === channelId) {
            seen.add(p.id);
            combined.push({
              id: p.id,
              channel_id: channelId,
              content: p.text,
              author: p.authorHandle,
              createdAtMs: p.createdAtMs,
              timestamp: new Date(p.createdAtMs).toISOString(),
            });
          }
        }
        for (const d of ctx.state.socialDms) {
          if (d.platform !== "discord" || seen.has(d.id)) continue;
          const matchesChannel =
            d.toHandle === channelId ||
            d.fromHandle === channelId ||
            (dmTarget !== undefined && (d.fromHandle === dmTarget || d.toHandle === dmTarget));
          if (matchesChannel) {
            seen.add(d.id);
            combined.push({
              id: d.id,
              channel_id: channelId,
              content: d.text,
              author: d.fromHandle,
              createdAtMs: d.createdAtMs,
              timestamp: new Date(d.createdAtMs).toISOString(),
            });
          }
        }
        combined.sort((a, b) => a.createdAtMs - b.createdAtMs);
        const msgs = combined.slice(-50).map(({ createdAtMs: _ts, ...rest }) => rest);
        return { service: "discord", response: jsonResponse(msgs, 200, rateHeaders), rateLimit: rateMeta };
      }
    }
    if (req.method === "POST" && subPath === "/api/v10/users/@me/channels") {
      const recipientId = strField(body, "recipient_id") || "discord_user";
      const channelId = `dm_${recipientId}`;
      ctx.state.socialDmChannels.set(channelId, {
        channelId,
        platform: "discord",
        recipientId,
        createdAtMs: nowMs,
      });
      return { service: "discord", response: jsonResponse({ id: channelId, type: 1, recipients: [{ id: recipientId }] }, 200, rateHeaders), rateLimit: rateMeta };
    }
    const threadMatch = /^\/api\/v10\/channels\/([^/]+)\/threads$/.exec(subPath);
    if (req.method === "POST" && threadMatch) {
      const threadId = ctx.registry.nextId(ctx.state, "dc_thr");
      return { service: "discord", response: jsonResponse({ id: threadId, parent_id: threadMatch[1], name: strField(body, "name", "thread") }, 201, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "youtube_shorts") {
    if (
      req.method === "PUT" &&
      (subPath.startsWith("/upload/youtube/v3/videos") || subPath.startsWith("/upload/"))
    ) {
      const uploadId = url.searchParams.get("upload_id") || subPath.split("/").at(-1) || ctx.registry.nextId(ctx.state, "yt");
      const existing = ctx.state.socialPosts.get(uploadId);
      const post =
        existing ??
        createPost(ctx, "youtube_shorts", acc, "Uploaded Network Short", accountGuard.shadowbanned, accountGuard.reachMultiplier, "shorts");
      post.status = "published";
      return {
        service: "youtube_shorts",
        response: jsonResponse(
          {
            kind: "youtube#video",
            id: post.id,
            url: `https://www.youtube.com/shorts/${post.id}`,
            snippet: {
              title: post.text,
              description: post.text,
              channelTitle: acc.handle,
              publishedAt: new Date(post.createdAtMs).toISOString(),
            },
            status: { uploadStatus: "processed", privacyStatus: "public" },
          },
          200,
          rateHeaders,
        ),
        responseSummary: { id: post.id, resumableComplete: true },
        rateLimit: rateMeta,
      };
    }
    if (
      req.method === "POST" &&
      (subPath === "/v3/videos" ||
        subPath === "/videos" ||
        subPath === "/publish" ||
        subPath === "/shorts" ||
        subPath === "/youtube/v3/videos" ||
        subPath === "/upload/youtube/v3/videos")
    ) {
      const snippet =
        body.snippet && typeof body.snippet === "object" && !Array.isArray(body.snippet)
          ? (body.snippet as Record<string, unknown>)
          : {};
      const statusObj =
        body.status && typeof body.status === "object" && !Array.isArray(body.status)
          ? (body.status as Record<string, unknown>)
          : {};
      const title = strField(snippet, "title") || strField(body, "title", "Network Short");
      const description = strField(snippet, "description") || strField(body, "description") || strField(body, "caption", title);
      const uploadType = (url.searchParams.get("uploadType") ?? "").toLowerCase();
      const post = createPost(ctx, "youtube_shorts", acc, `${title} — ${description}`, accountGuard.shadowbanned, accountGuard.reachMultiplier, "shorts");
      const uploadLocation = `${ctx.baseUrl}/social/youtube_shorts/upload/youtube/v3/videos?uploadType=resumable&upload_id=${encodeURIComponent(post.id)}`;
      const ytHeaders: Record<string, string> = {
        ...rateHeaders,
        ...(uploadType === "resumable" ? { location: uploadLocation } : {}),
      };
      const statusCode = subPath === "/upload/youtube/v3/videos" && uploadType === "resumable" ? 200 : 201;
      return {
        service: "youtube_shorts",
        response: jsonResponse(
          {
            kind: "youtube#video",
            id: post.id,
            url: `https://www.youtube.com/shorts/${post.id}`,
            snippet: {
              title,
              description,
              channelTitle: acc.handle,
              publishedAt: new Date(post.createdAtMs).toISOString(),
            },
            status: {
              uploadStatus: "processed",
              privacyStatus: strField(statusObj, "privacyStatus") || strField(body, "privacyStatus", "public"),
            },
          },
          statusCode,
          ytHeaders,
        ),
        responseSummary: { id: post.id, shadowbanned: post.shadowbanned, uploadType: uploadType || "direct" },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    if (
      req.method === "GET" &&
      (subPath === "/v3/videos" || subPath === "/videos" || subPath === "/shorts" || subPath === "/youtube/v3/videos")
    ) {
      const items = [...ctx.state.socialPosts.values()]
        .filter((p) => p.platform === "youtube_shorts")
        .map((p) => ({
          kind: "youtube#video",
          id: p.id,
          url: `https://www.youtube.com/shorts/${p.id}`,
          snippet: { title: p.text, publishedAt: new Date(p.createdAtMs).toISOString() },
          statistics: { viewCount: String(p.impressions), likeCount: String(p.likes), commentCount: String(p.replies) },
        }));
      return {
        service: "youtube_shorts",
        response: jsonResponse({ kind: "youtube#videoListResponse", items }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
  }

  return {
    service: platform,
    response: jsonResponse({ error: `Unhandled ${platform} route ${req.method} ${subPath}` }, 404, rateHeaders),
    rateLimit: rateMeta,
  };
}
