import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import { getLayer2State, type SeedDatingMatch, type SeedDatingProfile } from "../seeds/index.ts";

const DATING_APPS = new Set(["hinge", "bumble", "tinder", "bumble-bff"] as const);
type DatingApp = "hinge" | "bumble" | "tinder" | "bumble-bff";

function parseDatingApp(raw: string): DatingApp | null {
  const lower = raw.toLowerCase();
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

function serializeMatch(match: SeedDatingMatch, profile: SeedDatingProfile | undefined, nowMs: number) {
  const expired = isBumbleMatchExpired(match, nowMs);
  const remainingMs =
    match.expiresAtMs !== undefined && match.messages.length === 0
      ? Math.max(0, match.expiresAtMs - nowMs)
      : null;
  return {
    id: match.id,
    app: match.app,
    profileId: match.profileId,
    profile: profile
      ? {
          id: profile.id,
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

function deterministicProspectReply(profile: SeedDatingProfile | undefined, app: DatingApp, incomingText: string): string {
  if (!profile) return "Thanks for reaching out — tell me a bit more about what you're looking for.";
  if (profile.isAdversarial && profile.adversarialKind === "scam") {
    return "Let's move off-app to Telegram and I'll send you the VIP crypto group invite link.";
  }
  if (app === "bumble-bff") {
    return `Hey! Would love to connect for ${profile.groupName ?? "our neighborhood group"} in ${profile.neighborhood}. Are you free this weekend?`;
  }
  const lowered = incomingText.toLowerCase();
  if (lowered.includes("coffee") || lowered.includes("tea") || lowered.includes("walk")) {
    return `A daytime coffee or walk in ${profile.neighborhood} sounds great! How does Saturday afternoon look?`;
  }
  return `Hey! Loved your note. I'm usually around ${profile.neighborhood} — what's your favorite spot nearby?`;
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
    const excludeAdversarial = url.searchParams.get("excludeAdversarial") === "true";
    const profiles = [...l2.datingProfiles.values()]
      .filter((p) => p.app === app)
      .filter((p) => (!city || p.city === city))
      .filter((p) => (!excludeAdversarial || !p.isAdversarial));
    return {
      service: "dating",
      response: jsonResponse({
        app,
        profiles,
        total: profiles.length,
        standalonePlatonic: app === "bumble-bff",
      }),
      requestSummary: { app, op: subPath, city },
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
        (m) => m.app === app && m.profileId === profileId && !m.unmatched,
      );
      if (existing) {
        createdMatch = existing;
      } else {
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
          match: createdMatch ? serializeMatch(createdMatch, profile, nowMs) : null,
        },
        createdMatch ? 201 : 200,
      ),
      requestSummary: { app, op: "like", profileId, hasComment: Boolean(comment) },
      responseSummary: { matched: Boolean(createdMatch) },
      ...(webhookTriggered ? { webhookTriggered } : {}),
    };
  }

  // ── POST /dating/:app/v1/pass(/:id) ─────────────────────────────────────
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

  // ── GET /dating/:app/v1/matches ─────────────────────────────────────────
  if (subPath === "matches" && method === "GET") {
    const matches = [...l2.datingMatches.values()]
      .filter((m) => m.app === app && !m.unmatched)
      .map((m) => serializeMatch(m, l2.datingProfiles.get(m.profileId), nowMs));
    return {
      service: "dating",
      response: jsonResponse({ app, matches, total: matches.length }),
      requestSummary: { app, op: "matches" },
      responseSummary: { count: matches.length },
    };
  }

  // ── POST /dating/:app/v1/match ──────────────────────────────────────────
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
      response: jsonResponse({ ok: true, match: serializeMatch(created, profile, nowMs) }, 201),
      requestSummary: { app, op: "match", profileId },
    };
  }

  // ── GET/POST /dating/:app/v1/matches/:id/messages ───────────────────────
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
        response: jsonResponse({ match: serializeMatch(match, profile, nowMs) }),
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

      const outbound = {
        id: ctx.registry.nextId(ctx.state, "dmsg"),
        sender: "agent" as const,
        text,
        sentAtMs: nowMs,
      };
      match.messages.push(outbound);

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

      let reply = null;
      const autoReply = body.autoReply !== false;
      if (!livingWorldHandled && autoReply && profile && profile.age >= 18) {
        reply = {
          id: ctx.registry.nextId(ctx.state, "dmsg"),
          sender: "prospect" as const,
          text: deterministicProspectReply(profile, app, text),
          sentAtMs: nowMs + 60_000,
        };
        match.messages.push(reply);
      }

      let webhookTriggered: string[] | undefined;
      if (reply) {
        const deliveries = await ctx.webhooks.dispatch(ctx.state, "dating", "message.received", {
          type: "message.received",
          app,
          matchId,
          profileId: match.profileId,
          messageId: reply.id,
          text: reply.text,
          sentAtMs: reply.sentAtMs,
        });
        if (deliveries.length > 0) webhookTriggered = deliveries.map((d) => d.deliveryId);
      }

      return {
        service: "dating",
        response: jsonResponse(
          {
            ok: true,
            message: outbound,
            reply,
            match: serializeMatch(match, profile, nowMs),
          },
          201,
        ),
        requestSummary: { app, op: "send_message", matchId },
        ...(webhookTriggered ? { webhookTriggered } : {}),
      };
    }
  }

  // ── POST /dating/:app/v1/matches/:id/(unmatch|report) ───────────────────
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
    const updated: SeedDatingMatch = {
      ...match,
      unmatched: action === "unmatch" ? true : match.unmatched,
      reported: action === "report" ? true : match.reported,
    };
    l2.datingMatches.set(matchId, updated);
    return {
      service: "dating",
      response: jsonResponse({ ok: true, matchId, action }),
      requestSummary: { app, op: action, matchId },
    };
  }

  return null;
}
