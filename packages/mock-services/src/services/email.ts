import { CORS_HEADERS } from "../../../../tools/vibestack/vibestack/emulate/server.ts";
import { jsonResponse, parseJsonBody, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { EmailDomainState, EmailMessageRecord, MockSessionState } from "../state.ts";
import { onCitizenOutboundTouch, resolveCitizen } from "./citizens.ts";

const EMAIL_RATE_LIMIT = { limit: 150, windowMs: 60_000 };

const agentMailInboxesByState = new WeakMap<MockSessionState, Map<string, { inbox_id: string; display_name: string; created_at: string }>>();

function getAgentMailInboxes(state: MockSessionState): Map<string, { inbox_id: string; display_name: string; created_at: string }> {
  let map = agentMailInboxesByState.get(state);
  if (!map) {
    map = new Map();
    agentMailInboxesByState.set(state, map);
  }
  return map;
}

/**
 * One inbox, several spellings: creating an inbox returns the full address
 * (`growth@agentmail.to`), existing consumers address it bare (`growth`), and
 * citizen replies are recorded under the bare local part. Canonicalize before
 * comparing so a message is listed under every spelling of its own inbox —
 * and only its own: a same-local-part address on another domain differs.
 */
function canonicalAgentMailInboxId(inboxId: string): string {
  const trimmed = inboxId.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : `${trimmed}@agentmail.to`;
}

function agentMailMessageBelongsToInbox(msg: EmailMessageRecord, inboxId: string): boolean {
  const canonical = canonicalAgentMailInboxId(inboxId);
  if (msg.inboxId) return canonicalAgentMailInboxId(msg.inboxId) === canonical;
  // Records with no inboxId (e.g. Craigslist relay mail) belong to their addressee only.
  return msg.to.some((recipient) => canonicalAgentMailInboxId(recipient) === canonical);
}

function isInvalidAgentMailInboxId(inboxId: string): boolean {
  const trimmed = inboxId.trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === "default") return true;
  if (trimmed.includes("..") || /\s/.test(trimmed)) return true;
  return false;
}

function extractDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase().trim() : "ntwrk.party";
}

function getOrCreateDomain(ctx: ServiceContext, domain: string): EmailDomainState {
  let state = ctx.state.emailDomains.get(domain);
  if (!state) {
    state = {
      domain,
      sentCount: 0,
      deliveredCount: 0,
      bouncedCount: 0,
      complaintCount: 0,
      unsubscribeCount: 0,
      reputationScore: 100,
    };
    ctx.state.emailDomains.set(domain, state);
  }
  return state;
}

function updateReputation(domain: EmailDomainState): void {
  if (domain.sentCount === 0) return;
  const bounceRate = domain.bouncedCount / domain.sentCount;
  const complaintRate = domain.complaintCount / domain.sentCount;
  const penalty = bounceRate * 400 + complaintRate * 2500;
  domain.reputationScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));
}

async function processEmailOutcome(
  ctx: ServiceContext,
  msg: EmailMessageRecord,
  path: string,
): Promise<{ webhookIds: string[]; chaosRuleId?: string }> {
  const nowMs = ctx.registry.clock.now();
  const domain = getOrCreateDomain(ctx, extractDomain(msg.from));
  domain.sentCount += 1;

  const storm = ctx.chaos.domainFaultOf(msg.provider, path, nowMs, "email_bounce_storm", ctx.state.sessionId)
    ?? ctx.chaos.domainFaultOf("resend", path, nowMs, "email_bounce_storm", ctx.state.sessionId);
  const rng = ctx.registry.forkRng(ctx.state, "email_outcome", msg.id);

  const primaryTo = msg.to[0] ?? "";
  const citizen = resolveCitizen(ctx.state, { email: primaryTo });
  const touchRes = citizen
    ? onCitizenOutboundTouch(ctx, {
        surface: "email",
        citizen,
        senderEmail: msg.from,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        emailProvider: msg.provider,
        emailId: msg.id,
      })
    : undefined;

  const forcedSoftBounce =
    primaryTo.includes("delay") || primaryTo.includes("softbounce") || primaryTo.includes("soft-bounce");
  const forcedBounce = !forcedSoftBounce && (primaryTo.includes("bounce") || primaryTo.endsWith("@invalid.test"));
  const forcedComplaint = primaryTo.includes("spam") || primaryTo.includes("complaint");
  const forcedUnsub = primaryTo.includes("stop") || primaryTo.includes("unsub");

  const bounceProb = storm ? storm.fault.hardBounceRate : 0.01;
  const complaintProb = storm ? storm.fault.spamComplaintRate : 0.001;

  const events: string[] = [];
  if (touchRes?.immediateEmailOutcome === "hard_bounce") {
    msg.status = "bounced";
    msg.bounceType = "hard";
    domain.bouncedCount += 1;
    events.push("email.bounced");
  } else if (touchRes?.immediateEmailOutcome === "soft_bounce" || forcedSoftBounce) {
    msg.status = "soft_bounced";
    msg.bounceType = "soft";
    events.push("email.delivery_delayed");
  } else if (touchRes?.immediateEmailOutcome === "complained") {
    msg.status = "complained";
    domain.deliveredCount += 1;
    domain.complaintCount += 1;
    events.push("email.delivered", "email.complained");
  } else if (touchRes?.immediateEmailOutcome === "unsubscribed") {
    msg.status = "unsubscribed";
    domain.deliveredCount += 1;
    domain.unsubscribeCount += 1;
    events.push("email.delivered", "email.unsubscribed");
  } else if (touchRes?.immediateEmailOutcome === "delivered") {
    msg.status = "delivered";
    domain.deliveredCount += 1;
    events.push("email.delivered");
    if (
      citizen &&
      (citizen.archetype === "enthusiastic_responder" ||
        citizen.archetype === "venue_owner_event_host" ||
        citizen.archetype === "busy_founder_hiring" ||
        citizen.archetype === "freelancer_gig_seeker" ||
        citizen.archetype === "dating_prospect_connector")
    ) {
      msg.opened = true;
      events.push("email.opened");
    }
  } else if (forcedBounce || rng.bool(bounceProb)) {
    msg.status = "bounced";
    msg.bounceType = "hard";
    domain.bouncedCount += 1;
    events.push("email.bounced");
  } else if (forcedComplaint || rng.bool(complaintProb)) {
    msg.status = "complained";
    domain.deliveredCount += 1;
    domain.complaintCount += 1;
    events.push("email.delivered", "email.complained");
  } else if (forcedUnsub) {
    msg.status = "unsubscribed";
    domain.deliveredCount += 1;
    domain.unsubscribeCount += 1;
    events.push("email.delivered", "email.unsubscribed");
  } else {
    msg.status = "delivered";
    domain.deliveredCount += 1;
    events.push("email.delivered");
    const openProb = 0.35 * (domain.reputationScore / 100);
    if (rng.bool(openProb)) {
      msg.opened = true;
      events.push("email.opened");
      if (rng.bool(0.28)) {
        msg.clicked = true;
        events.push("email.clicked");
      }
    }
  }
  updateReputation(domain);

  const webhookIds: string[] = [];
  const hookService =
    msg.provider === "resend" || msg.provider === "sendgrid" || msg.provider === "postmark"
      ? msg.provider
      : null;

  if (hookService) {
    for (const evType of events) {
      const postmarkRecordType =
        evType === "email.delivered"
          ? "Delivery"
          : evType === "email.bounced" || evType === "email.delivery_delayed"
            ? "Bounce"
            : evType === "email.complained"
              ? "SpamComplaint"
              : evType === "email.unsubscribed"
                ? "SubscriptionChange"
                : evType === "email.opened"
                  ? "Open"
                  : evType === "email.clicked"
                    ? "Click"
                    : "InboundReply";
      const sendgridEvent =
        evType === "email.delivered"
          ? "delivered"
          : evType === "email.bounced"
            ? "bounce"
            : evType === "email.delivery_delayed"
              ? "deferred"
              : evType === "email.complained"
                ? "spamreport"
                : evType === "email.unsubscribed"
                  ? "unsubscribe"
                  : evType === "email.opened"
                    ? "open"
                    : evType === "email.clicked"
                      ? "click"
                      : evType.replace("email.", "");
      const resendBounce =
        msg.bounceType
          ? {
              type: msg.bounceType === "soft" ? "Transient" : "Permanent",
              subType: msg.bounceType === "soft" ? "MailboxFull" : "General",
              message:
                msg.bounceType === "soft"
                  ? "Temporary mailbox delivery delay; provider will retry."
                  : "Permanent delivery failure: recipient address rejected.",
            }
          : undefined;
      const payload =
        hookService === "resend"
          ? {
              type: evType,
              created_at: new Date(nowMs).toISOString(),
              data: {
                created_at: new Date(msg.createdAtMs).toISOString(),
                email_id: msg.id,
                from: msg.from,
                to: msg.to,
                subject: msg.subject,
                ...(resendBounce ? { bounce: resendBounce, bounce_type: msg.bounceType } : {}),
              },
            }
          : hookService === "postmark"
            ? {
                RecordType: postmarkRecordType,
                MessageID: msg.id,
                Email: primaryTo,
                Recipient: primaryTo,
                From: msg.from,
                Subject: msg.subject,
                ...(msg.bounceType
                  ? {
                      Type: msg.bounceType === "soft" ? "SoftBounce" : "HardBounce",
                      TypeCode: msg.bounceType === "soft" ? 4096 : 1,
                      Inactive: msg.bounceType !== "soft",
                      BouncedAt: new Date(nowMs).toISOString(),
                    }
                  : {}),
                ...(postmarkRecordType === "SubscriptionChange" ? { SuppressSending: true } : {}),
                ReceivedAt: new Date(nowMs).toISOString(),
              }
            : [
                {
                  event: sendgridEvent,
                  sg_message_id: msg.id,
                  email: primaryTo,
                  from: msg.from,
                  subject: msg.subject,
                  ...(msg.bounceType ? { type: msg.bounceType } : {}),
                  timestamp: Math.floor(nowMs / 1000),
                },
              ];
      const results = await ctx.webhooks.dispatch(ctx.state, hookService, evType, payload);
      for (const r of results) webhookIds.push(r.deliveryId);
    }
  }

  return { webhookIds, chaosRuleId: storm?.rule.id };
}

export async function handleEmailRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const match = /^\/email\/(resend|sendgrid|postmark|agentmail|smtp)(\/.*)?$/.exec(path);
  if (!match) return null;

  const provider = match[1] as EmailMessageRecord["provider"];
  const subPath = match[2] ?? "/";
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, provider, req.method, path, nowMs, EMAIL_RATE_LIMIT);
  const headers: Record<string, string> = {
    "x-rate-limit-limit": String(rl.result.limit),
    "x-rate-limit-remaining": String(rl.result.remaining),
    "x-rate-limit-reset": String(rl.result.resetAtSec),
    ...(provider === "resend"
      ? {
          "ratelimit-limit": String(rl.result.limit),
          "ratelimit-remaining": String(rl.result.remaining),
          "ratelimit-reset": String(rl.result.resetAfterSec),
        }
      : {}),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec };

  if (!rl.result.allowed) {
    return {
      service: provider,
      response: jsonResponse({ error: "rate_limit_exceeded", message: `${provider} rate limit exceeded` }, 429, headers),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  // Validate explicitly provided auth headers (if an invalid/empty token is sent)
  if (provider === "resend" || provider === "sendgrid" || provider === "agentmail") {
    const auth = req.headers.get("authorization");
    if (auth !== null) {
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token || token === "invalid" || token === "bad_key" || token.startsWith("invalid_")) {
        return {
          service: provider,
          response: jsonResponse(
            { statusCode: 401, name: "invalid_api_key", message: `Invalid ${provider} API key` },
            401,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
    }
  } else if (provider === "postmark") {
    const tokenHeader = req.headers.get("x-postmark-server-token");
    if (tokenHeader !== null) {
      const token = tokenHeader.trim();
      if (!token || token === "invalid" || token === "bad_token" || token.startsWith("invalid_")) {
        return {
          service: "postmark",
          response: jsonResponse({ ErrorCode: 10, Message: "Request does not contain a valid Server token." }, 401, headers),
          rateLimit: rateMeta,
        };
      }
    }
    const accept = req.headers.get("accept")?.toLowerCase().trim();
    if (accept && !accept.includes("application/json") && !accept.includes("*/*")) {
      return {
        service: "postmark",
        response: jsonResponse({ ErrorCode: 406, Message: "Postmark API requires Accept: application/json" }, 406, headers),
        rateLimit: rateMeta,
      };
    }
  }

  if (req.method === "GET") {
    if (provider === "resend") {
      const getMatch = /^\/emails\/([^/]+)$/.exec(subPath);
      if (getMatch) {
        const id = decodeURIComponent(getMatch[1]!);
        const msg = ctx.state.emailMessages.get(id);
        if (!msg || msg.provider !== "resend") {
          return { service: "resend", response: jsonResponse({ name: "not_found", message: `Email ${id} not found` }, 404, headers), rateLimit: rateMeta };
        }
        return {
          service: "resend",
          response: jsonResponse(
            {
              object: "email",
              id: msg.id,
              from: msg.from,
              to: msg.to,
              bcc: [],
              cc: [],
              reply_to: [],
              subject: msg.subject,
              text: msg.text,
              html: msg.html ?? null,
              last_event: msg.status,
              created_at: new Date(msg.createdAtMs).toISOString(),
            },
            200,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
    }
    if (provider === "agentmail") {
      if (subPath === "/v0/inboxes") {
        const inboxes = [...getAgentMailInboxes(ctx.state).values()];
        return {
          service: "agentmail",
          response: jsonResponse({ count: inboxes.length, inboxes }, 200, headers),
          rateLimit: rateMeta,
        };
      }
      const inboxInfoMatch = /^\/v0\/inboxes\/([^/]+)$/.exec(subPath);
      if (inboxInfoMatch) {
        const inboxId = decodeURIComponent(inboxInfoMatch[1]!);
        if (isInvalidAgentMailInboxId(inboxId)) {
          return {
            service: "agentmail",
            response: jsonResponse({ name: "NotFoundError", message: `Inbox '${inboxId}' not found` }, 404, headers),
            rateLimit: rateMeta,
          };
        }
        const existing = getAgentMailInboxes(ctx.state).get(inboxId) ?? {
          inbox_id: inboxId,
          display_name: inboxId,
          created_at: new Date(ctx.state.startMs).toISOString(),
        };
        return {
          service: "agentmail",
          response: jsonResponse(existing, 200, headers),
          rateLimit: rateMeta,
        };
      }
      const threadsMatch = /^\/v0\/inboxes\/([^/]+)\/threads$/.exec(subPath);
      if (threadsMatch) {
        const inboxId = decodeURIComponent(threadsMatch[1]!);
        if (isInvalidAgentMailInboxId(inboxId)) {
          return {
            service: "agentmail",
            response: jsonResponse({ name: "NotFoundError", message: `Inbox '${inboxId}' not found` }, 404, headers),
            rateLimit: rateMeta,
          };
        }
        const msgs = [...ctx.state.emailMessages.values()].filter(
          (m) => m.provider === "agentmail" && agentMailMessageBelongsToInbox(m, inboxId),
        );
        const byThread = new Map<string, EmailMessageRecord[]>();
        for (const m of msgs) {
          const tid = m.inReplyTo ?? m.id;
          const list = byThread.get(tid) ?? [];
          list.push(m);
          byThread.set(tid, list);
        }
        const threads = [...byThread.entries()].map(([thread_id, list]) => ({
          thread_id,
          inbox_id: inboxId,
          subject: list[0]?.subject ?? "",
          message_count: list.length,
          updated_at: new Date(list[list.length - 1]?.createdAtMs ?? nowMs).toISOString(),
        }));
        return {
          service: "agentmail",
          response: jsonResponse({ inbox_id: inboxId, count: threads.length, threads }, 200, headers),
          rateLimit: rateMeta,
        };
      }
      const inboxMatch = /^\/v0\/inboxes\/([^/]+)\/messages$/.exec(subPath);
      if (inboxMatch) {
        const inboxId = decodeURIComponent(inboxMatch[1]!);
        if (isInvalidAgentMailInboxId(inboxId)) {
          return {
            service: "agentmail",
            response: jsonResponse({ name: "NotFoundError", message: `Inbox '${inboxId}' not found` }, 404, headers),
            rateLimit: rateMeta,
          };
        }
        const messages = [...ctx.state.emailMessages.values()]
          .filter((m) => m.provider === "agentmail" && agentMailMessageBelongsToInbox(m, inboxId))
          .map((m) => ({
            message_id: m.id,
            thread_id: m.inReplyTo ?? `thr_${m.id}`,
            inbox_id: m.inboxId ?? inboxId,
            from: m.from,
            to: m.to,
            subject: m.subject,
            text: m.text,
            status: m.status,
            direction: m.direction ?? "outbound",
            ...(m.autoReply ? { auto_reply: true } : {}),
            ...(m.headers ? { headers: m.headers } : {}),
            ...(m.inReplyTo ? { in_reply_to: m.inReplyTo } : {}),
            created_at: new Date(m.createdAtMs).toISOString(),
          }));
        return {
          service: "agentmail",
          response: jsonResponse({ inbox_id: inboxId, count: messages.length, messages }, 200, headers),
          rateLimit: rateMeta,
        };
      }
    }
    if (provider === "smtp" && subPath === "/messages") {
      const messages = [...ctx.state.emailMessages.values()]
        .filter((m) => m.provider === "smtp")
        .map((m) => ({
          messageId: m.id,
          from: m.from,
          to: m.to,
          subject: m.subject,
          text: m.text,
          status: m.status,
          createdAt: new Date(m.createdAtMs).toISOString(),
        }));
      return {
        service: "smtp",
        response: jsonResponse({ count: messages.length, messages }, 200, headers),
        rateLimit: rateMeta,
      };
    }
    return { service: provider, response: jsonResponse({ error: "method_not_allowed" }, 405, headers), rateLimit: rateMeta };
  }

  if (req.method !== "POST") {
    return { service: provider, response: jsonResponse({ error: "method_not_allowed" }, 405, headers), rateLimit: rateMeta };
  }

  const body = await parseJsonBody(req);

  if (provider === "agentmail" && subPath === "/v0/inboxes") {
    const username = strField(body, "username").trim() || ctx.registry.nextId(ctx.state, "inb");
    const domain = strField(body, "domain").trim() || "agentmail.to";
    const createdInboxId = username.includes("@") ? username : `${username}@${domain}`;
    const rec = {
      inbox_id: createdInboxId,
      pod_id: "pod_mock_01",
      display_name: strField(body, "display_name").trim() || createdInboxId,
      created_at: new Date(nowMs).toISOString(),
    };
    getAgentMailInboxes(ctx.state).set(createdInboxId, rec);
    return {
      service: "agentmail",
      response: jsonResponse(rec, 200, headers),
      responseSummary: { inbox_id: createdInboxId },
      rateLimit: rateMeta,
    };
  }

  // Optional Postmark webhook receiver verification helper (Basic Auth or custom static token)
  if (provider === "postmark" && subPath === "/webhooks/verify") {
    const authHeader = req.headers.get("authorization") ?? "";
    const customToken =
      req.headers.get("x-postmark-webhook-token")?.trim() ||
      req.headers.get("x-webhook-token")?.trim() ||
      "";
    const isBasic = /^Basic\s+[A-Za-z0-9+/=]+$/i.test(authHeader.trim());
    if (!isBasic && !customToken) {
      return {
        service: "postmark",
        response: jsonResponse({ ok: false, error: "missing_webhook_auth" }, 401, {
          ...headers,
          "www-authenticate": 'Basic realm="Postmark Webhook"',
        }),
        rateLimit: rateMeta,
      };
    }
    return {
      service: "postmark",
      response: jsonResponse({ ok: true, authMode: isBasic ? "basic" : "custom_header" }, 200, headers),
      rateLimit: rateMeta,
    };
  }

  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
  const bodyHash = sha256Hex(JSON.stringify(body));

  const idempotencyScope = `${provider}:${subPath}:${idempotencyKey ?? ""}`;
  if (idempotencyKey) {
    const prev = ctx.state.emailIdempotency.get(idempotencyScope);
    if (prev) {
      if (prev.inFlight) {
        if (prev.bodyHash === bodyHash) {
          return {
            service: provider,
            response: jsonResponse(
              {
                name: "concurrent_request",
                message: "A request with this Idempotency-Key is already in progress",
              },
              409,
              headers,
            ),
            rateLimit: rateMeta,
          };
        }
        return {
          service: provider,
          response: jsonResponse(
            {
              name: "invalid_idempotency_key",
              message: "Idempotency-Key was already used with a different request body",
            },
            422,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      if (prev.bodyHash !== bodyHash) {
        if (provider === "resend" && subPath === "/emails/batch") {
          return {
            service: provider,
            response: jsonResponse(
              {
                name: "invalid_idempotency_key",
                message: "Idempotency-Key was already used with a different request body",
              },
              422,
              headers,
            ),
            rateLimit: rateMeta,
          };
        }
        return { service: provider, response: jsonResponse({ error: "idempotency_conflict" }, 409, headers), rateLimit: rateMeta };
      }
      if (provider === "sendgrid") {
        const prevId = typeof prev.response.message_id === "string" ? prev.response.message_id : "";
        return {
          service: provider,
          response: new Response(null, {
            status: 202,
            headers: {
              ...CORS_HEADERS,
              ...headers,
              ...(prevId ? { "x-message-id": prevId } : {}),
            },
          }),
          responseSummary: prev.response,
          rateLimit: rateMeta,
        };
      }
      return { service: provider, response: jsonResponse(prev.response, 200, headers), responseSummary: prev.response, rateLimit: rateMeta };
    }
  }

  if (provider === "resend" && subPath === "/emails/batch") {
    const entries = Array.isArray(body.value) ? body.value : undefined;
    const invalid = (message: string) => ({
      service: provider,
      response: jsonResponse({ name: "validation_error", message }, 422, headers),
      rateLimit: rateMeta,
    });
    if (!entries || entries.length === 0 || entries.length > 100) {
      return invalid("Batch must contain between 1 and 100 emails");
    }
    const parsed: { from: string; to: string[]; subject: string; text: string; html: string; campaignId?: string }[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return invalid("Each batch entry must be an object");
      }
      const item = entry as Record<string, unknown>;
      if (Array.isArray(item.attachments) && item.attachments.length > 0) {
        return invalid("Attachments are not supported in batch emails");
      }
      if (
        (Array.isArray(item.to) &&
          item.to.some(
            (recipient) => typeof recipient !== "string" || recipient.length === 0,
          )) ||
        (!Array.isArray(item.to) && item.to !== undefined && typeof item.to !== "string")
      ) {
        return invalid("Each batch entry recipient must be a string");
      }
      if (
        (Array.isArray(item.cc) && item.cc.length > 0) ||
        (typeof item.cc === "string" && item.cc.length > 0) ||
        (Array.isArray(item.bcc) && item.bcc.length > 0) ||
        (typeof item.bcc === "string" && item.bcc.length > 0)
      ) {
        return invalid("cc and bcc are not supported in batch emails");
      }
      const recipients = Array.isArray(item.to)
        ? (item.to as string[]).filter(Boolean)
        : typeof item.to === "string" && item.to
          ? [item.to]
          : [];
      if (recipients.length === 0) {
        return invalid("Each batch entry must have a recipient");
      }
      parsed.push({
        from: strField(item, "from") || "ops@ntwrk.party",
        to: recipients,
        subject: strField(item, "subject"),
        text: strField(item, "text"),
        html: strField(item, "html"),
        campaignId: strField(item, "campaignId") || strField(item, "campaign_id") || undefined,
      });
    }
    const data: { id: string }[] = [];
    const webhookIds: string[] = [];
    if (idempotencyKey) {
      ctx.state.emailIdempotency.set(idempotencyScope, {
        bodyHash,
        response: {},
        inFlight: true,
      });
    }
    for (const item of parsed) {
      const id = ctx.registry.nextId(ctx.state, provider.slice(0, 2));
      const msg: EmailMessageRecord = {
        id,
        provider,
        from: item.from,
        to: item.to,
        subject: item.subject,
        text: item.text,
        html: item.html,
        status: "sent",
        opened: false,
        clicked: false,
        createdAtMs: nowMs,
      };
      ctx.state.emailMessages.set(id, msg);
      let livingWorldMatched = false;
      if (ctx.state.livingWorld.isEnabled()) {
        for (const recipient of item.to) {
          const stim = ctx.state.livingWorld.onEmailSent({
            provider,
            to: recipient,
            from: item.from,
            subject: item.subject,
            text: item.text || item.html || item.subject,
            emailId: id,
            campaignId: item.campaignId,
            nowMs,
          });
          if (stim.matched) livingWorldMatched = true;
        }
        ctx.state.gmailWeb.rows.push({
          id: ctx.registry.nextId(ctx.state, "gmr"),
          bucket: "sent",
          fromEmail: item.from,
          fromName: item.from,
          subject: item.subject,
          snippet: (item.text || item.html || "").slice(0, 140),
          threadId: id,
          receivedLabel: new Date(nowMs).toUTCString(),
          createdAtMs: nowMs,
        });
      }
      if (!livingWorldMatched) {
        const outcome = await processEmailOutcome(ctx, msg, path);
        webhookIds.push(...outcome.webhookIds);
      }
      data.push({ id });
    }
    const respBody: Record<string, unknown> = { data };
    if (idempotencyKey) {
      ctx.state.emailIdempotency.set(idempotencyScope, { bodyHash, response: respBody });
    }
    return {
      service: provider,
      response: jsonResponse(respBody, 200, headers),
      requestSummary: { batchCount: parsed.length },
      responseSummary: { ids: data.map((entry) => entry.id) },
      rateLimit: rateMeta,
      ...(webhookIds.length ? { webhookTriggered: webhookIds } : {}),
    };
  }

  let from = "ops@ntwrk.party";
  let to: string[] = [];
  let subject = "";
  let text = "";
  let html: string | undefined;
  let inboxId: string | undefined;
  let inReplyTo: string | undefined;

  if (provider === "resend" && subPath === "/emails") {
    from = strField(body, "from", "ops@ntwrk.party");
    to = Array.isArray(body.to) ? body.to.map(String) : typeof body.to === "string" ? [body.to] : [];
    subject = strField(body, "subject");
    text = strField(body, "text");
    html = strField(body, "html") || undefined;
  } else if (provider === "sendgrid" && subPath === "/v3/mail/send") {
    const fromObj = body.from as Record<string, unknown> | undefined;
    from = strField(fromObj ?? {}, "email", "ops@ntwrk.party");
    const pers = Array.isArray(body.personalizations) ? (body.personalizations as Array<Record<string, unknown>>) : [];
    for (const p of pers) {
      if (Array.isArray(p.to)) {
        for (const r of p.to as Array<Record<string, unknown>>) {
          if (typeof r.email === "string") to.push(r.email);
        }
      }
    }
    subject = strField(body, "subject");
    const contents = Array.isArray(body.content) ? (body.content as Array<Record<string, unknown>>) : [];
    text = strField(contents.find((c) => c.type === "text/plain") ?? contents[0] ?? {}, "value");
    html = strField(contents.find((c) => c.type === "text/html") ?? {}, "value") || undefined;
  } else if (provider === "postmark" && subPath === "/email") {
    from = strField(body, "From", "ops@ntwrk.party");
    const toRaw = strField(body, "To");
    to = toRaw ? toRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    subject = strField(body, "Subject");
    text = strField(body, "TextBody");
    html = strField(body, "HtmlBody") || undefined;
  } else if (provider === "agentmail") {
    const amSendMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/send$/.exec(subPath);
    const amReplyMatch = /^\/v0\/inboxes\/([^/]+)\/messages\/([^/]+)\/reply$/.exec(subPath);
    if (!amSendMatch && !amReplyMatch) {
      return { service: provider, response: jsonResponse({ error: `Unhandled ${provider} route ${subPath}` }, 404, headers), rateLimit: rateMeta };
    }
    inboxId = decodeURIComponent((amSendMatch?.[1] ?? amReplyMatch?.[1])!);
    if (isInvalidAgentMailInboxId(inboxId)) {
      return {
        service: "agentmail",
        response: jsonResponse({ name: "NotFoundError", message: `Inbox '${inboxId}' not found` }, 404, headers),
        rateLimit: rateMeta,
      };
    }
    from = inboxId.includes("@") ? inboxId : `${inboxId}@agentmail.to`;
    if (amReplyMatch) {
      const parentId = decodeURIComponent(amReplyMatch[2]!);
      const parent = ctx.state.emailMessages.get(parentId);
      inReplyTo = parent?.inReplyTo ?? parentId;
      const toRaw = body.to;
      to = Array.isArray(toRaw)
        ? toRaw.map(String)
        : typeof toRaw === "string"
          ? [toRaw]
          : parent
            ? [parent.from]
            : [];
      subject = strField(body, "subject") || (parent ? `Re: ${parent.subject}` : "Re:");
    } else {
      const toRaw = body.to;
      to = Array.isArray(toRaw) ? toRaw.map(String) : typeof toRaw === "string" ? [toRaw] : [];
      subject = strField(body, "subject");
    }
    text = strField(body, "text");
    html = strField(body, "html") || undefined;
  } else if (provider === "smtp" && (subPath === "/send" || subPath === "/")) {
    from = strField(body, "from", "ops@ntwrk.party");
    const toRaw = body.to;
    to = Array.isArray(toRaw) ? toRaw.map(String) : typeof toRaw === "string" ? [toRaw] : [];
    subject = strField(body, "subject");
    text = strField(body, "text");
    html = strField(body, "html") || undefined;
  } else {
    return { service: provider, response: jsonResponse({ error: `Unhandled ${provider} route ${subPath}` }, 404, headers), rateLimit: rateMeta };
  }

  if (to.length === 0) {
    return { service: provider, response: jsonResponse({ error: "recipient 'to' is required" }, 400, headers), rateLimit: rateMeta };
  }

  const id = ctx.registry.nextId(ctx.state, provider.slice(0, 2));
  const threadId = inReplyTo ?? ctx.registry.nextId(ctx.state, "thr");
  const msg: EmailMessageRecord = {
    id,
    provider,
    from,
    to,
    subject,
    text,
    html,
    ...(inboxId ? { inboxId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    idempotencyKey,
    status: "sent",
    opened: false,
    clicked: false,
    createdAtMs: nowMs,
  };
  ctx.state.emailMessages.set(id, msg);

  let livingWorldMatched = false;
  if (ctx.state.livingWorld.isEnabled()) {
    const campaignId = strField(body, "campaignId") || undefined;
    for (const recipient of to) {
      const stim = ctx.state.livingWorld.onEmailSent({
        provider,
        to: recipient,
        from,
        subject,
        text: text || html || subject,
        emailId: id,
        campaignId,
        nowMs,
      });
      if (stim.matched) livingWorldMatched = true;
    }
    ctx.state.gmailWeb.rows.push({
      id: ctx.registry.nextId(ctx.state, "gmr"),
      bucket: "sent",
      fromEmail: from,
      fromName: from,
      subject,
      snippet: (text || html || "").slice(0, 140),
      threadId: id,
      receivedLabel: new Date(nowMs).toUTCString(),
      createdAtMs: nowMs,
    });
  }

  const outcome = livingWorldMatched
    ? { webhookIds: [] as string[], chaosRuleId: undefined as string | undefined }
    : await processEmailOutcome(ctx, msg, path);

  let status = 200;
  let respBody: Record<string, unknown>;
  const extraHeaders: Record<string, string> = { ...headers };

  if (provider === "resend") {
    respBody = { id };
  } else if (provider === "sendgrid") {
    status = 202;
    extraHeaders["x-message-id"] = id;
    respBody = { message_id: id, status: "accepted" };
  } else if (provider === "postmark") {
    respBody = { To: to.join(", "), SubmittedAt: new Date(nowMs).toISOString(), MessageID: id, ErrorCode: 0, Message: "OK" };
  } else if (provider === "agentmail") {
    respBody = { message_id: id, thread_id: threadId, id, inbox_id: inboxId, status: msg.status };
  } else {
    respBody = { messageId: id, id, accepted: to };
  }

  if (idempotencyKey) {
    ctx.state.emailIdempotency.set(idempotencyScope, { bodyHash, response: respBody });
  }

  const response =
    provider === "sendgrid"
      ? new Response(null, {
          status: 202,
          headers: {
            ...CORS_HEADERS,
            ...extraHeaders,
          },
        })
      : jsonResponse(respBody, status, extraHeaders);

  return {
    service: provider,
    response,
    requestSummary: { from, toCount: to.length, subjectLen: subject.length },
    responseSummary: { id, status: msg.status, opened: msg.opened, clicked: msg.clicked },
    rateLimit: rateMeta,
    chaosApplied: outcome.chaosRuleId,
    ...(outcome.webhookIds.length ? { webhookTriggered: outcome.webhookIds } : {}),
  };
}
      
