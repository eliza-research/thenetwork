import type { RateLimitConfig } from "../chaos.ts";
import { jsonResponse, parseFormBody, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { SocialAccountState, SocialPlatform, SocialPostRecord } from "../state.ts";
import { normalizeLinkedInSlug } from "../world/population.ts";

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
      ctx.state.socialDms.push({
        id: dmId,
        platform: "x",
        fromHandle: acc.handle,
        toHandle,
        text,
        createdAtMs: nowMs,
        delivered: !accountGuard.shadowbanned,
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
      const resBody = { data: { dm_conversation_id: `conv_${toHandle}`, dm_event_id: dmId } };
      return {
        service: "x",
        response: jsonResponse(resBody, 201, rateHeaders),
        requestSummary: { toHandle, textLen: text.length },
        responseSummary: resBody.data,
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const userMatch = /^\/2\/users\/by\/username\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && userMatch) {
      const target = getOrCreateAccount(ctx, "x", decodeURIComponent(userMatch[1]!));
      const data = { data: { id: target.userId, name: target.handle, username: target.handle } };
      return { service: "x", response: jsonResponse(data, 200, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "instagram") {
    const mediaMatch = /^\/v21\.0\/([^/]+)\/media$/.exec(subPath);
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
    const publishMatch = /^\/v21\.0\/([^/]+)\/media_publish$/.exec(subPath);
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
    const statusMatch = /^\/v21\.0\/([^/]+)$/.exec(subPath);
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
        response: jsonResponse({ id: container.id, status_code: "FINISHED", published_id: container.publishedPostId ?? null }, 200, rateHeaders),
        rateLimit: rateMeta,
      };
    }
    const msgMatch = /^\/v21\.0\/([^/]+)\/messages$/.exec(subPath);
    if (req.method === "POST" && msgMatch) {
      const recipient = (body.recipient as Record<string, unknown> | undefined)?.id;
      const msgObj = body.message as Record<string, unknown> | undefined;
      const text = strField(msgObj ?? body, "text");
      const toHandle = typeof recipient === "string" ? recipient : "ig_recipient";
      const dmId = ctx.registry.nextId(ctx.state, "ig_dm");
      ctx.state.socialDms.push({
        id: dmId,
        platform: "instagram",
        fromHandle: acc.handle,
        toHandle,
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
      return {
        service: "instagram",
        response: jsonResponse({ recipient_id: recipient ?? "ig_recipient", message_id: dmId }, 200, rateHeaders),
        responseSummary: { message_id: dmId },
        rateLimit: rateMeta,
        chaosApplied: accountGuard.chaosRuleId,
      };
    }
    const commentMatch = /^\/v21\.0\/([^/]+)\/comments$/.exec(subPath);
    if (req.method === "POST" && commentMatch) {
      const mediaId = commentMatch[1]!;
      const text = strField(body, "message") || strField(body, "text");
      const commentId = ctx.registry.nextId(ctx.state, "ig_cmt");
      const post = ctx.state.socialPosts.get(mediaId);
      if (post) {
        post.comments.push({ id: commentId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
      }
      return { service: "instagram", response: jsonResponse({ id: commentId }, 200, rateHeaders), rateLimit: rateMeta };
    }
    const insightsMatch = /^\/v21\.0\/([^/]+)\/insights$/.exec(subPath);
    if (req.method === "GET" && insightsMatch) {
      const post = ctx.state.socialPosts.get(insightsMatch[1]!);
      const reach = post ? post.impressions : 0;
      const nonFollowerReach = post && !post.shadowbanned ? Math.round(post.impressions * 0.65) : 0;
      return {
        service: "instagram",
        response: jsonResponse({
          data: [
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
    if (req.method === "POST" && subPath === "/v2/post/publish/video/init") {
      const postInfo = (body.post_info as Record<string, unknown> | undefined) ?? body;
      const title = strField(postInfo, "title") || "short video";
      const post = createPost(ctx, "tiktok", acc, title, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      if (accountGuard.shadowbanned) {
        post.impressions = Math.min(post.impressions, 180);
      }
      const resBody = { data: { publish_id: post.id, upload_url: `${ctx.baseUrl}/social/tiktok/upload/${post.id}` }, error: { code: "ok", message: "" } };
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
    const subFeedMatch = /^\/r\/([^/]+)\/(new|hot)\.json$/.exec(subPath);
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
      const post = createPost(ctx, "reddit", acc, title, accountGuard.shadowbanned, accountGuard.reachMultiplier, sr);
      return {
        service: "reddit",
        response: jsonResponse({ json: { errors: [], data: { id: post.id, name: `t3_${post.id}`, url: `https://www.reddit.com/r/${sr}/comments/${post.id}/` } } }, 200, rateHeaders),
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
      }
      return { service: "reddit", response: jsonResponse({ json: { errors: [], data: { things: [{ data: { id: commentId, body: text } }] } } }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && subPath === "/api/compose") {
      const to = strField(body, "to");
      const text = strField(body, "text");
      const dmId = ctx.registry.nextId(ctx.state, "rd_dm");
      ctx.state.socialDms.push({ id: dmId, platform: "reddit", fromHandle: acc.handle, toHandle: to, text, createdAtMs: nowMs, delivered: !accountGuard.shadowbanned });
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onSocialDm({
          platform: "reddit",
          toHandle: to,
          text,
          campaignId: strField(body, "campaignId") || undefined,
          nowMs,
        });
      }
      return { service: "reddit", response: jsonResponse({ json: { errors: [], data: { id: dmId } } }, 200, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "linkedin") {
    if (req.method === "GET" && subPath === "/v2/me") {
      return { service: "linkedin", response: jsonResponse({ id: acc.userId, localizedFirstName: acc.handle }, 200, rateHeaders), rateLimit: rateMeta };
    }
    if (req.method === "POST" && (subPath === "/v2/invitations" || subPath === "/rest/invitations")) {
      const inviteeRaw = strField(body, "invitee") || strField(body, "handle") || strField(body, "recipient");
      const handleRaw = strField(body, "handle") || inviteeRaw;
      const pop = ctx.state.livingWorld.getPopulation();
      const matchedPerson = pop.resolveByAnyIdentifier(handleRaw) ?? pop.resolveByAnyIdentifier(inviteeRaw);
      const handle = matchedPerson?.linkedin.handle || normalizeLinkedInSlug(handleRaw || inviteeRaw || "li_member");
      const invitee = inviteeRaw || matchedPerson?.linkedin.urn || `urn:li:person:${handle}`;
      const message = strField(body, "message") || strField(body, "note") || undefined;
      const campaignId = strField(body, "campaignId") || undefined;
      const id = ctx.registry.nextId(ctx.state, "li_inv");
      const record = {
        id,
        invitee,
        handle,
        ...(message ? { message } : {}),
        ...(campaignId ? { campaignId } : {}),
        status: "pending" as const,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      ctx.state.linkedinInvitations.set(id, record);
      if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
        ctx.state.livingWorld.onLinkedInInvite({
          invitee,
          handle,
          message,
          invitationId: id,
          campaignId,
          nowMs,
        });
      }
      const createdAt = new Date(nowMs).toISOString();
      return {
        service: "linkedin",
        response: jsonResponse(
          { id, invitee, handle, status: record.status, createdAt },
          201,
          { ...rateHeaders, "x-restli-id": id },
        ),
        requestSummary: { invitee, handle, hasMessage: Boolean(message) },
        responseSummary: { id, handle, status: record.status },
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
          const person = pop.resolveByAnyIdentifier(inv.handle) ?? pop.resolveByAnyIdentifier(inv.invitee);
          if (ctx.state.livingWorld.isEnabled() && person && person.linkedin.connectionStatus !== "none") {
            inv.status = person.linkedin.connectionStatus;
            if (person.linkedin.respondedAtMs) {
              inv.updatedAtMs = Math.max(inv.updatedAtMs, person.linkedin.respondedAtMs);
            }
          }
          return {
            id: inv.id,
            handle: inv.handle,
            invitee: inv.invitee,
            status: inv.status,
            ...(inv.message ? { message: inv.message } : {}),
            createdAt: new Date(inv.createdAtMs).toISOString(),
            updatedAt: new Date(inv.updatedAtMs).toISOString(),
          };
        })
        .filter((el) => (!statusFilter || el.status === statusFilter) && (!handleFilter || el.handle === handleFilter));
      return {
        service: "linkedin",
        response: jsonResponse({ elements }, 200, rateHeaders),
        responseSummary: { count: elements.length },
        rateLimit: rateMeta,
      };
    }
    if (req.method === "GET" && (subPath === "/v2/connections" || subPath === "/rest/connections")) {
      const pop = ctx.state.livingWorld.getPopulation();
      const byHandle = new Map<string, { id: string; handle: string; invitee: string; status: "accepted"; updatedAt: string }>();
      for (const conn of ctx.state.linkedinConnections.values()) {
        byHandle.set(conn.handle, {
          id: conn.id,
          handle: conn.handle,
          invitee: conn.invitee,
          status: "accepted",
          updatedAt: new Date(conn.updatedAtMs).toISOString(),
        });
      }
      for (const inv of ctx.state.linkedinInvitations.values()) {
        const person = pop.resolveByAnyIdentifier(inv.handle) ?? pop.resolveByAnyIdentifier(inv.invitee);
        if (ctx.state.livingWorld.isEnabled() && person && person.linkedin.connectionStatus !== "none") {
          inv.status = person.linkedin.connectionStatus;
          if (person.linkedin.respondedAtMs) inv.updatedAtMs = Math.max(inv.updatedAtMs, person.linkedin.respondedAtMs);
        }
        if (inv.status === "accepted") {
          byHandle.set(inv.handle, {
            id: inv.id,
            handle: inv.handle,
            invitee: inv.invitee,
            status: "accepted",
            updatedAt: new Date(inv.updatedAtMs).toISOString(),
          });
        }
      }
      return {
        service: "linkedin",
        response: jsonResponse({ elements: [...byHandle.values()] }, 200, rateHeaders),
        responseSummary: { count: byHandle.size },
        rateLimit: rateMeta,
      };
    }
    if (req.method === "POST" && (subPath === "/v2/rest/posts" || subPath === "/rest/posts" || subPath === "/v2/ugcPosts")) {
      const text = strField(body, "commentary") || strField(body, "text");
      const post = createPost(ctx, "linkedin", acc, text, accountGuard.shadowbanned, accountGuard.reachMultiplier);
      const urn = `urn:li:share:${post.id}`;
      return {
        service: "linkedin",
        response: jsonResponse({ id: urn }, 201, { ...rateHeaders, "x-restli-id": urn }),
        responseSummary: { id: urn, shadowbanned: post.shadowbanned },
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
      const dmIds: string[] = [];
      for (const to of recipients) {
        const dmId = ctx.registry.nextId(ctx.state, "li_dm");
        dmIds.push(dmId);
        ctx.state.socialDms.push({ id: dmId, platform: "linkedin", fromHandle: acc.handle, toHandle: to, text, createdAtMs: nowMs, delivered: !accountGuard.shadowbanned });
        if (ctx.state.livingWorld.isEnabled() && !accountGuard.shadowbanned) {
          ctx.state.livingWorld.onLinkedInDm({
            toHandle: to,
            text,
            campaignId,
            nowMs,
          });
        }
      }
      return {
        service: "linkedin",
        response: jsonResponse({ id: dmIds[0], ids: dmIds, recipients }, 201, rateHeaders),
        responseSummary: { id: dmIds[0], recipientCount: recipients.length },
        rateLimit: rateMeta,
      };
    }
    const commentMatch = /^\/v2\/socialActions\/([^/]+)\/comments$/.exec(subPath);
    if (req.method === "POST" && commentMatch) {
      const cmtId = ctx.registry.nextId(ctx.state, "li_cmt");
      const targetObj = decodeURIComponent(commentMatch[1]!);
      const postId = targetObj.replace(/^urn:li:share:/, "");
      const post = ctx.state.socialPosts.get(postId);
      const msgObj = body.message as Record<string, unknown> | undefined;
      const text = strField(msgObj ?? body, "text") || strField(body, "comment");
      if (post && text) {
        post.comments.push({ id: cmtId, author: acc.handle, text, createdAtMs: nowMs });
        post.replies += 1;
      }
      return { service: "linkedin", response: jsonResponse({ id: cmtId, object: targetObj, text }, 201, rateHeaders), rateLimit: rateMeta };
    }
  }

  if (platform === "discord") {
    const chMsgMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/.exec(subPath);
    if (chMsgMatch) {
      const channelId = chMsgMatch[1]!;
      if (req.method === "POST") {
        const content = strField(body, "content");
        const post = createPost(ctx, "discord", acc, content, accountGuard.shadowbanned, accountGuard.reachMultiplier, channelId);
        const dmChan = ctx.state.socialDmChannels.get(channelId);
        if (dmChan || channelId.startsWith("dm_")) {
          const recipientId = dmChan?.recipientId ?? channelId.slice(3);
          ctx.state.socialDms.push({
            id: post.id,
            platform: "discord",
            fromHandle: acc.handle,
            toHandle: recipientId,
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
      const title = strField(snippet, "title") || strField(body, "title", "Network Short");
      const description = strField(snippet, "description") || strField(body, "description") || strField(body, "caption", title);
      const post = createPost(ctx, "youtube_shorts", acc, `${title} — ${description}`, accountGuard.shadowbanned, accountGuard.reachMultiplier, "shorts");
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
              privacyStatus: strField(body, "privacyStatus", "public"),
            },
          },
          201,
          rateHeaders,
        ),
        responseSummary: { id: post.id, shadowbanned: post.shadowbanned },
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
