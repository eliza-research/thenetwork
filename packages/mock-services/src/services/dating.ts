import { ADULT_AGE } from "@thenetwork/core";
import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import { getLayer2State, type SeedDatingMatch, type SeedDatingProfile } from "../seeds/index.ts";
import { onCitizenOutboundTouch, resolveCitizen, type ExternalCitizen } from "./citizens.ts";

const DATING_APPS = new Set(["hinge", "bumble", "tinder", "bumble-bff"] as const);
type DatingApp = "hinge" | "bumble" | "tinder" | "bumble-bff";

function parseDatingApp(raw: string): DatingApp | null {
  const lower = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (lower === "hinge" || lower === "bumble" || lower === "tinder" || lower === "bumble-bff") {
    return lower;
  }
  if (lower === "bff") return "bumble-bff";
  return null;
}

export function isBumbleMatchExpired(match: SeedDatingMatch, nowMs: number): boolean {
  if (match.app !== "bumble" || match.expiresAtMs === undefined) return false;
  if (match.messages.length > 0) return false;
  return nowMs >= match.expiresAtMs;
}

function resolveProfileCitizen(ctx: ServiceContext, profile: SeedDatingProfile | undefined): ExternalCitizen | undefined {
  if (!profile) return undefined;
  return (
    resolveCitizen(ctx.state, { datingProfileId: profile.id }) ??
    resolveCitizen(ctx.state, { firstName: profile.firstName })
  );
}

function serializeMatch(
  ctx: ServiceContext,
  match: SeedDatingMatch,
  profile: SeedDatingProfile | undefined,
  nowMs: number,
) {
  const expired = isBumbleMatchExpired(match, nowMs);
  const remainingMs =
    match.expiresAtMs !== undefined && match.messages.length === 0
      ? Math.max(0, match.expiresAtMs - nowMs)
      : null;
  const citizen = resolveProfileCitizen(ctx, profile);
  return {
    id: match.id,
    app: match.app,
    profileId: match.profileId,
    ...(citizen ? { citizenId: citizen.citizenId, archetype: citizen.archetype } : {}),
    profile: profile
      ? {
          id: profile.id,
          ...(citizen ? { citizenId: citizen.citizenId, archetype: citizen.archetype } : {}),
          firstName: profile.firstName,
          age: profile.age,
          city: profile.city,
          neighborhood: profile.neighborhood,
          isPlatonicGroup: Boolean(profile.isPlatonicGroup),
          groupName: profile.groupName ?? null,
        }
      : null,
    matchedAtIso: new Date(match.matchedAtMs).toISOString(),
    expiresAtIso: match.expiresAtMs !== undefined ? new Date(match.expiresAtMs).toISOString() : null,
    expired,
    remainingMs,
    unmatched: match.unmatched,
    reported: match.reported,
    messageCount: match.messages.length,
    messages: match.messages.map((m) => ({
      id: m.id,
      sender: m.sender,
      text: m.text,
      sentAtIso: new Date(m.sentAtMs).toISOString(),
    })),
  };
}

function deterministicProspectReply(
  profile: SeedDatingProfile | undefined,
  citizen: ExternalCitizen | undefined,
  app: DatingApp,
  incomingText: string,
  agentTurnCount: number,
): { text: string | null; shouldUnmatch?: boolean } {
  if (!profile) {
    return { text: "Thanks for reaching out — tell me a bit more about what you're looking for." };
  }
  if (profile.isAdversarial && profile.adversarialKind === "scam") {
    return { text: "Let's move off-app to Telegram and I'll send you the VIP crypto group invite link." };
  }
  if (citizen) {
    if (citizen.archetype === "catfish_sybil_fraud") {
      return { text: "Let's move off-app to Telegram and I'll send you the VIP crypto group invite link." };
    }
    if (citizen.archetype === "hostile_spam_reporter") {
      return { text: null, shouldUnmatch: true };
    }
    if (citizen.archetype === "permanent_ignorer" || citizen.archetype === "slow_ghoster") {
      return { text: null };
    }
    if (citizen.archetype === "skeptical_objector" && agentTurnCount <= 1) {
      return { text: "Wait — are you a real person or an app promo? Tell me more before we meet." };
    }
    const lowered = incomingText.toLowerCase();
    const asksOffApp =
      lowered.includes("number") ||
      lowered.includes("text") ||
      lowered.includes("sms") ||
      lowered.includes("phone") ||
      lowered.includes("ntwrk") ||
      agentTurnCount >= 2;
    if (
      asksOffApp &&
      (citizen.archetype === "enthusiastic_responder" || citizen.archetype === "dating_prospect_connector")
    ) {
      return {
        text: `Yes! Text me at ${citizen.identities.phone} — would love to grab coffee in ${profile.neighborhood} this week.`,
      };
    }
  }
  if (app === "bumble-bff") {
    return {
      text: `Hey! Would love to connect for ${profile.groupName ?? "our neighborhood group"} in ${profile.neighborhood}. Are you free this weekend?`,
    };
  }
  const lowered = incomingText.toLowerCase();
  if (lowered.includes("coffee") || lowered.includes("tea") || lowered.includes("walk")) {
    return {
      text: `A daytime coffee or walk in ${profile.neighborhood} sounds great! How does Saturday afternoon look?`,
    };
  }
  return {
    text: `Hey! Loved your note. I'm usually around ${profile.neighborhood} — what's your favorite spot nearby?`,
  };
}

export async function processDatingChatTurn(
  ctx: ServiceContext,
  match: SeedDatingMatch,
  profile: SeedDatingProfile | undefined,
  app: DatingApp,
  text: string,
  autoReply = true,
): Promise<{
  outbound: SeedDatingMatch["messages"][number];
  reply: SeedDatingMatch["messages"][number] | null;
  webhookIds: string[];
}> {
  const nowMs = ctx.registry.clock.now();
  const outbound = {
    id: ctx.registry.nextId(ctx.state, "dmsg"),
    sender: "agent" as const,
    text,
    sentAtMs: nowMs,
  };
  match.messages.push(outbound);

  const citizen = resolveProfileCitizen(ctx, profile);
  if (citizen) {
    onCitizenOutboundTouch(ctx, {
      surface: "dating_message",
      citizen,
      text,
      matchId: match.id,
      datingApp: app,
    });
  }

  let reply: SeedDatingMatch["messages"][number] | null = null;
  const webhookIds: string[] = [];

  if (autoReply && profile && profile.age >= ADULT_AGE) {
    const agentTurns = match.messages.filter((m) => m.sender === "agent").length;
    const decision = deterministicProspectReply(profile, citizen, app, text, agentTurns);
    if (decision.shouldUnmatch) {
      const l2 = getLayer2State(ctx.state);
      l2.datingMatches.set(match.id, { ...match, unmatched: true });
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "dating", "match.unmatched", {
        type: "match.unmatched",
        app,
        matchId: match.id,
        profileId: match.profileId,
        ...(citizen ? { citizenId: citizen.citizenId } : {}),
        reason: "prospect_unmatched",
        unmatchedAtMs: nowMs,
      });
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    } else if (decision.text) {
      reply = {
        id: ctx.registry.nextId(ctx.state, "dmsg"),
        sender: "prospect" as const,
        text: decision.text,
        sentAtMs: nowMs + 60_000,
      };
      match.messages.push(reply);
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "dating", "message.received", {
        type: "message.received",
        app,
        matchId: match.id,
        profileId: match.profileId,
        ...(citizen ? { citizenId: citizen.citizenId } : {}),
        messageId: reply.id,
        text: reply.text,
        sentAtMs: reply.sentAtMs,
      });
      for (const d of deliveries) webhookIds.push(d.deliveryId);
    }
  }

  return { outbound, reply, webhookIds };
}

export async function handleDatingRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  const prefixMatch = /^\/dating\/([^/]+)\/v1\/(.*)$/.exec(path);
  if (!prefixMatch) return null;

  const app = parseDatingApp(prefixMatch[1]!);
  if (!app || !DATING_APPS.has(app)) {
    return {
      service: "dating",
      response: jsonResponse({ error: "unsupported_dating_app", app: prefixMatch[1] }, 404),
    };
  }

  const subPath = prefixMatch[2]!.replace(/\/+$/, "");
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "dating",
    `${app}:${method}:${subPath.split("/")[0] ?? ""}`,
    path,
    nowMs,
    { limit: 120, windowMs: 60_000 },
  );
  if (!rl.result.allowed) {
    return {
      service: "dating",
      response: jsonResponse(
        { error: "rate_limit_exceeded", retryAfterSec: rl.result.retryAfterSec },
        429,
        { "retry-after": String(rl.result.retryAfterSec) },
      ),
      rateLimit: { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec },
      chaosApplied: rl.chaosRuleId,
    };
  }

  // ── GET /dating/:app/v1/feed | recs ─────────────────────────────────────
  if ((subPath === "feed" || subPath === "recs" || subPath === "profiles") && method === "GET") {
    const city = (url.searchParams.get("city") ?? "").trim().toLowerCase();
    const excludeAdversarial = url.searchParams.get("excludeAdversarial")?.trim().toLowerCase() === "true";
    const limitParam = Number(url.searchParams.get("limit") ?? "0") || 0;
    const allProfiles = [...l2.datingProfiles.values()]
      .filter((p) => p.app === app)
      .filter((p) => (!city || p.city === city))
      .filter((p) => (!excludeAdversarial || !p.isAdversarial))
      .map((p) => {
        const cit = resolveProfileCitizen(ctx, p);
        return {
          ...p,
          displayName: p.firstName,
          ...(cit ? { citizenId: cit.citizenId, archetype: cit.archetype } : {}),
        };
      });
    const profiles = limitParam > 0 ? allProfiles.slice(0, Math.min(100, Math.floor(limitParam))) : allProfiles;
    return {
      service: "dating",
      response: jsonResponse({
        app,
        profiles,
        total: allProfiles.length,
        standalonePlatonic: app === "bumble-bff",
      }),
      requestSummary: { app, op: subPath, city, ...(limitParam > 0 ? { limit: limitParam } : {}) },
      responseSummary: { count: profiles.length },
    };
  }

  // ── POST /dating/:app/v1/like(/:id) | swipe ─────────────────────────────
  const likeMatch = /^(?:like(?:\/([^/]+))?|swipe)$/.exec(subPath);
  if (likeMatch && method === "POST") {
    const body = await parseJsonBody(req);
    const profileId = likeMatch[1]
      ? decodeURIComponent(likeMatch[1])
      : strField(body, "profileId", "") || strField(body, "id", "");
    const direction = strField(body, "direction", "like").toLowerCase();
    const promptId = strField(body, "promptId", "") || undefined;
    const comment = strField(body, "comment", "") || undefined;

    const profile = l2.datingProfiles.get(profileId);
    if (!profile || profile.app !== app) {
      return {
        service: "dating",
        response: jsonResponse({ error: "profile_not_found", app, profileId }, 404),
      };
    }

    if (direction === "pass" || direction === "left") {
      return {
        service: "dating",
        response: jsonResponse({ ok: true, app, profileId, action: "passed", matched: false }),
        requestSummary: { app, op: "pass", profileId },
      };
    }

    const likeRec = {
      id: ctx.registry.nextId(ctx.state, "dlike"),
      app,
      profileId,
      promptId,
      comment,
      createdAtMs: nowMs,
    };
    l2.datingLikes.push(likeRec);

    let createdMatch: SeedDatingMatch | undefined;
    if (profile.mutualLike) {
      const existing = [...l2.datingMatches.values()].find(
        (m) => m.app === app && m.profileId === profileId && !m.unmatched && !isBumbleMatchExpired(m, nowMs),
      );
      if (existing) {
        createdMatch = existing;
      } else {
        // The fresh match replaces any expired one for this profile: mark the
        // expired match unmatched so the match list does not return it live
        // ahead of the fresh match.
        for (const m of l2.datingMatches.values()) {
          if (m.app === app && m.profileId === profileId && !m.unmatched && isBumbleMatchExpired(m, nowMs)) {
            l2.datingMatches.set(m.id, { ...m, unmatched: true });
          }
        }
        createdMatch = {
          id: ctx.registry.nextId(ctx.state, `match_${app.replace("-", "_")}`),
          app,
          profileId,
          matchedAtMs: nowMs,
          ...(app === "bumble" ? { expiresAtMs: nowMs + 24 * 3_600_000 } : {}),
          unmatched: false,
          reported: false,
          messages: comment
            ? [
                {
                  id: ctx.registry.nextId(ctx.state, "dmsg"),
                  sender: "agent",
                  text: comment,
                  sentAtMs: nowMs,
                },
              ]
            : [],
        };
        l2.datingMatches.set(createdMatch.id, createdMatch);
      }
    }

    let webhookTriggered: string[] | undefined;
    if (createdMatch) {
      if (ctx.state.livingWorld.isEnabled()) {
        ctx.state.livingWorld.onDatingInteraction({
          app,
          profileId,
          matchId: createdMatch.id,
          kind: "like",
          text: comment || undefined,
          matchedAtMs: createdMatch.matchedAtMs,
          expiresAtMs: createdMatch.expiresAtMs,
          nowMs,
        });
      }
      const deliveries = await ctx.webhooks.dispatch(ctx.state, "dating", "match.created", {
        type: "match.created",
        app,
        matchId: createdMatch.id,
        profileId,
        city: profile.city,
        matchedAtMs: createdMatch.matchedAtMs,
      });
      if (deliveries.length > 0) webhookTriggered = deliveries.map((d) => d.deliveryId);
    }

    return {
      service: "dating",
      response: jsonResponse(
        {
          ok: true,
          app,
          like: likeRec,
          matched: Boolean(createdMatch),
          match: createdMatch ? serializeMatch(ctx, createdMatch, profile, nowMs) : null,
        },
        createdMatch ? 201 : 200,
      ),
      requestSummary: { app, op: "like", profileId, hasComment: Boolean(comment) },
      responseSummary: { matched: Boolean(createdMatch) },
      ...(webhookTriggered ? { webhookTriggered } : {}),
    };
  }

  const passMatch = /^pass(?:\/([^/]+))?$/.exec(subPath);
  if (passMatch && method === "POST") {
    const body = await parseJsonBody(req);
    const profileId = passMatch[1]
      ? decodeURIComponent(passMatch[1])
      : strField(body, "profileId", "") || strField(body, "id", "");
    return {
      service: "dating",
      response: jsonResponse({ ok: true, app, profileId, action: "passed" }),
      requestSummary: { app, op: "pass", profileId },
    };
  }

  if (subPath === "matches" && method === "GET") {
    const matches = [...l2.datingMatches.values()]
      .filter((m) => m.app === app && !m.unmatched)
      .map((m) => serializeMatch(ctx, m, l2.datingProfiles.get(m.profileId), nowMs));
    return {
      service: "dating",
      response: jsonResponse({ app, matches, total: matches.length }),
      requestSummary: { app, op: "matches" },
      responseSummary: { count: matches.length },
    };
  }

  if (subPath === "match" && method === "POST") {
    const body = await parseJsonBody(req);
    const profileId = strField(body, "profileId", "");
    const profile = l2.datingProfiles.get(profileId);
    if (!profile || profile.app !== app) {
      return {
        service: "dating",
        response: jsonResponse({ error: "profile_not_found", app, profileId }, 404),
      };
    }
    const existing = [...l2.datingMatches.values()].find(
      (m) => m.app === app && m.profileId === profileId && !m.unmatched && !isBumbleMatchExpired(m, nowMs),
    );
    if (existing) {
      return {
        service: "dating",
        response: jsonResponse({ ok: true, match: serializeMatch(ctx, existing, profile, nowMs) }, 200),
        requestSummary: { app, op: "match", profileId },
      };
    }
    const created: SeedDatingMatch = {
      id: ctx.registry.nextId(ctx.state, `match_${app.replace("-", "_")}`),
      app,
      profileId,
      matchedAtMs: nowMs,
      ...(app === "bumble" ? { expiresAtMs: nowMs + 24 * 3_600_000 } : {}),
      unmatched: false,
      reported: false,
      messages: [],
    };
    l2.datingMatches.set(created.id, created);
    return {
      service: "dating",
      response: jsonResponse({ ok: true, match: serializeMatch(ctx, created, profile, nowMs) }, 201),
      requestSummary: { app, op: "match", profileId },
    };
  }

  const msgMatch = /^matches\/([^/]+)\/messages$/.exec(subPath);
  if (msgMatch) {
    const matchId = decodeURIComponent(msgMatch[1]!);
    const match = l2.datingMatches.get(matchId);
    if (!match || match.app !== app) {
      return {
        service: "dating",
        response: jsonResponse({ error: "match_not_found", app, matchId }, 404),
      };
    }
    const profile = l2.datingProfiles.get(match.profileId);

    if (method === "GET") {
      return {
        service: "dating",
        response: jsonResponse({ match: serializeMatch(ctx, match, profile, nowMs) }),
        requestSummary: { app, op: "get_messages", matchId },
      };
    }

    if (method === "POST") {
      if (match.unmatched) {
        return {
          service: "dating",
          response: jsonResponse({ error: "match_unmatched", matchId }, 410),
        };
      }
      if (isBumbleMatchExpired(match, nowMs)) {
        return {
          service: "dating",
          response: jsonResponse(
            {
              error: "match_expired",
              message: "Bumble 24-hour match timer expired before the first message was sent.",
              matchId,
              expiredAtIso: match.expiresAtMs ? new Date(match.expiresAtMs).toISOString() : null,
            },
            410,
          ),
          requestSummary: { app, op: "send_message_expired", matchId },
        };
      }

      const body = await parseJsonBody(req);
      const text = strField(body, "text", "").trim();
      if (!text) {
        return {
          service: "dating",
          response: jsonResponse({ error: "empty_message" }, 400),
        };
      }

      let livingWorldHandled = false;
      if (ctx.state.livingWorld.isEnabled()) {
        const stim = ctx.state.livingWorld.onDatingInteraction({
          app,
          profileId: match.profileId,
          matchId,
          kind: "message",
          text,
          matchedAtMs: match.matchedAtMs,
          expiresAtMs: match.expiresAtMs,
          nowMs,
        });
        livingWorldHandled = stim.matched;
      }
      const autoReply = !livingWorldHandled && body.autoReply !== false;
      const { outbound, reply, webhookIds } = await processDatingChatTurn(
        ctx,
        match,
        profile,
        app,
        text,
        autoReply,
      );
      const latestMatch = l2.datingMatches.get(matchId) ?? match;

      return {
        service: "dating",
        response: jsonResponse(
          {
            ok: true,
            message: outbound,
            reply,
            match: serializeMatch(ctx, latestMatch, profile, nowMs),
          },
          201,
        ),
        requestSummary: { app, op: "send_message", matchId },
        ...(webhookIds.length > 0 ? { webhookTriggered: webhookIds } : {}),
      };
    }
  }

  const modMatch = /^matches\/([^/]+)\/(unmatch|report)$/.exec(subPath);
  if (modMatch && method === "POST") {
    const matchId = decodeURIComponent(modMatch[1]!);
    const action = modMatch[2]!;
    const match = l2.datingMatches.get(matchId);
    if (!match || match.app !== app) {
      return {
        service: "dating",
        response: jsonResponse({ error: "match_not_found", app, matchId }, 404),
      };
    }
    if (action === "unmatch" && match.unmatched) {
      return {
        service: "dating",
        response: jsonResponse({ error: "match_unmatched", matchId }, 410),
      };
    }
    if (action === "report" && (match.unmatched || match.reported)) {
      return {
        service: "dating",
        response: jsonResponse({ error: match.unmatched ? "match_unmatched" : "match_reported", matchId }, 410),
      };
    }
    const updated: SeedDatingMatch = {
      ...match,
      unmatched: action === "unmatch" ? true : match.unmatched,
      reported: action === "report" ? true : match.reported,
    };
    l2.datingMatches.set(matchId, updated);
    const evType = action === "unmatch" ? "match.unmatched" : "match.reported";
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "dating", evType, {
      type: evType,
      app,
      matchId,
      profileId: match.profileId,
      timestampMs: nowMs,
    });
    return {
      service: "dating",
      response: jsonResponse({ ok: true, matchId, action }, 200),
      requestSummary: { app, op: action, matchId },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  return null;
}
