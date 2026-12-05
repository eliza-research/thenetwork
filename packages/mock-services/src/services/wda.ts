import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { WdaActionRecord } from "../state.ts";
import { getDevicesTwinState, type TwinDeviceRecord } from "./devices.ts";

const WDA_RATE_LIMIT = { limit: 120, windowMs: 60_000 };
const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function primaryIosDevice(ctx: ServiceContext): TwinDeviceRecord | undefined {
  const st = getDevicesTwinState(ctx.state);
  const preferred = st.devices.get("IOS-TWIN-0001");
  if (preferred) return preferred;
  for (const d of st.devices.values()) {
    if (d.platform === "ios") return d;
  }
  return undefined;
}

function wdaDeviceGate(
  ios: TwinDeviceRecord | undefined,
  headers: Record<string, string>,
  rateMeta: { limit: number; remaining: number; resetAtSec: number },
): ServiceResult | null {
  if (!ios) return null;
  if (!ios.online) {
    return {
      service: "wda",
      response: jsonResponse(
        { ok: false, error: "device_offline", value: { error: "device_offline", message: `iOS device ${ios.serial} is offline` } },
        503,
        headers,
      ),
      rateLimit: rateMeta,
    };
  }
  if (ios.captchaActive) {
    return {
      service: "wda",
      response: jsonResponse(
        {
          ok: false,
          status: "needs_takeover",
          challenge_required: true,
          value: { error: "challenge_required", message: `iOS device ${ios.serial} requires human CAPTCHA takeover` },
        },
        403,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: "device_captcha_active",
    };
  }
  return null;
}

function recordAction(
  ctx: ServiceContext,
  sessionId: string,
  kind: WdaActionRecord["kind"],
  payload?: Record<string, unknown>,
): WdaActionRecord {
  const rec: WdaActionRecord = {
    id: ctx.registry.nextId(ctx.state, "wda_act"),
    sessionId,
    kind,
    ...(payload ? { payload } : {}),
    atMs: ctx.registry.clock.now(),
  };
  ctx.state.wda.actions.push(rec);
  if (ctx.state.wda.actions.length > 2000) {
    ctx.state.wda.actions.splice(0, ctx.state.wda.actions.length - 2000);
  }
  return rec;
}

export async function handleWdaRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/wda")) return null;

  const subPath = path.slice("/wda".length) || "/";
  const nowMs = ctx.registry.clock.now();

  const rl = ctx.chaos.checkRateLimit(
    ctx.state.sessionId,
    "wda",
    `${req.method}:${subPath.split("/").slice(0, 3).join("/")}`,
    path,
    nowMs,
    WDA_RATE_LIMIT,
  );
  const headers: Record<string, string> = {
    "x-rate-limit-limit": String(rl.result.limit),
    "x-rate-limit-remaining": String(rl.result.remaining),
    "x-rate-limit-reset": String(rl.result.resetAtSec),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = {
    limit: rl.result.limit,
    remaining: rl.result.remaining,
    resetAtSec: rl.result.resetAtSec,
  };

  if (!rl.result.allowed) {
    return {
      service: "wda",
      response: jsonResponse(
        { value: { error: "rate_limit_exceeded", message: "WDA rate limit exceeded" } },
        429,
        headers,
      ),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  const ios = primaryIosDevice(ctx);

  if (req.method === "GET" && subPath === "/status") {
    const activeSessionId = [...ctx.state.wda.sessions.keys()].at(-1) ?? null;
    const online = ios?.online ?? true;
    const payload = {
      sessionId: activeSessionId,
      value: {
        state: online ? "success" : "offline",
        ready: online,
        online,
        ...(ios ? { tempC: ios.tempC, batteryPct: ios.batteryPct, charging: ios.charging, captchaActive: ios.captchaActive } : {}),
        os: {
          name: "iOS",
          version: ctx.state.wda.osVersion,
          sdkVersion: ctx.state.wda.osVersion,
        },
        ios: {
          ip: "127.0.0.1",
        },
        build: {
          time: new Date(ctx.state.startMs).toISOString(),
        },
      },
    };
    return {
      service: "wda",
      response: jsonResponse(payload, 200, headers),
      responseSummary: { ready: online, online, sessionId: activeSessionId, osVersion: ctx.state.wda.osVersion, ...(ios ? { tempC: ios.tempC } : {}) },
      rateLimit: rateMeta,
    };
  }

  if (req.method === "POST" && subPath === "/session") {
    const body = await parseJsonBody(req);
    const sessionId = ctx.registry.nextId(ctx.state, "wda_sess");
    const capabilities =
      body.capabilities && typeof body.capabilities === "object" && !Array.isArray(body.capabilities)
        ? (body.capabilities as Record<string, unknown>)
        : {};
    ctx.state.wda.sessions.set(sessionId, {
      sessionId,
      capabilities,
      createdAtMs: nowMs,
    });
    recordAction(ctx, sessionId, "create_session", { capabilities });
    const payload = {
      sessionId,
      value: {
        sessionId,
        capabilities: {
          device: "iphone",
          sdkVersion: ctx.state.wda.osVersion,
          ...capabilities,
        },
      },
    };
    return {
      service: "wda",
      response: jsonResponse(payload, 200, headers),
      responseSummary: { sessionId },
      rateLimit: rateMeta,
    };
  }

  const sessionDeleteMatch = /^\/session\/([^/]+)$/.exec(subPath);
  if (req.method === "DELETE" && sessionDeleteMatch) {
    const sessionId = decodeURIComponent(sessionDeleteMatch[1]!);
    if (!ctx.state.wda.sessions.has(sessionId)) {
      return {
        service: "wda",
        response: jsonResponse(
          { value: { error: "invalid session id", message: `Session ${sessionId} does not exist` } },
          404,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }
    ctx.state.wda.sessions.delete(sessionId);
    ctx.state.wda.closedSessions += 1;
    recordAction(ctx, sessionId, "delete_session");
    return {
      service: "wda",
      response: jsonResponse({ sessionId: null, value: null }, 200, headers),
      responseSummary: { deletedSessionId: sessionId, closedSessions: ctx.state.wda.closedSessions },
      rateLimit: rateMeta,
    };
  }

  const sessionActionMatch = /^\/session\/([^/]+)(\/.+)$/.exec(subPath);
  if (sessionActionMatch) {
    const sessionId = decodeURIComponent(sessionActionMatch[1]!);
    const actionPath = sessionActionMatch[2]!;
    const session = ctx.state.wda.sessions.get(sessionId);
    if (!session) {
      return {
        service: "wda",
        response: jsonResponse(
          { value: { error: "invalid session id", message: `Session ${sessionId} does not exist` } },
          404,
          headers,
        ),
        rateLimit: rateMeta,
      };
    }

    if (req.method === "GET" && actionPath === "/wda/batteryInfo") {
      recordAction(ctx, sessionId, "battery_info");
      const level = ios ? Number((ios.batteryPct / 100).toFixed(2)) : ctx.state.wda.batteryLevel;
      ctx.state.wda.batteryLevel = level;
      const stateCode = ios?.charging === false ? 1 : 2;
      return {
        service: "wda",
        response: jsonResponse(
          {
            sessionId,
            value: {
              level,
              state: stateCode,
              ...(ios ? { tempC: ios.tempC, online: ios.online, captchaActive: ios.captchaActive } : {}),
            },
          },
          200,
          headers,
        ),
        responseSummary: { sessionId, level, ...(ios ? { tempC: ios.tempC, online: ios.online } : {}) },
        rateLimit: rateMeta,
      };
    }

    if (req.method === "POST" && actionPath === "/wda/tap/0") {
      const blocked = wdaDeviceGate(ios, headers, rateMeta);
      if (blocked) return blocked;
      const body = await parseJsonBody(req);
      const x = Math.round(numField(body, "x", 0));
      const y = Math.round(numField(body, "y", 0));
      recordAction(ctx, sessionId, "tap", { x, y });
      ios?.actionLog.push({ atMs: nowMs, kind: "tap", detail: { sessionId, x, y } });
      return {
        service: "wda",
        response: jsonResponse({ sessionId, value: null }, 200, headers),
        requestSummary: { sessionId, x, y },
        responseSummary: { ok: true, kind: "tap" },
        rateLimit: rateMeta,
      };
    }

    if (req.method === "POST" && actionPath === "/wda/keys") {
      const blocked = wdaDeviceGate(ios, headers, rateMeta);
      if (blocked) return blocked;
      const body = await parseJsonBody(req);
      const rawChars = Array.isArray(body.value) ? body.value.map(String) : [];
      const text = rawChars.join("");
      recordAction(ctx, sessionId, "keys", { value: rawChars, text });
      ios?.actionLog.push({ atMs: nowMs, kind: "keys", detail: { sessionId, textLen: text.length } });
      return {
        service: "wda",
        response: jsonResponse({ sessionId, value: null }, 200, headers),
        requestSummary: { sessionId, textLen: text.length },
        responseSummary: { ok: true, kind: "keys" },
        rateLimit: rateMeta,
      };
    }

    if (req.method === "POST" && actionPath === "/wda/apps/launch") {
      const blocked = wdaDeviceGate(ios, headers, rateMeta);
      if (blocked) return blocked;
      const body = await parseJsonBody(req);
      const bundleId = strField(body, "bundleId");
      if (!bundleId) {
        return {
          service: "wda",
          response: jsonResponse(
            { value: { error: "invalid argument", message: "bundleId is required" } },
            400,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
      session.activeBundleId = bundleId;
      if (ios) {
        ios.lastBundleOrPackage = bundleId;
        ios.actionLog.push({ atMs: nowMs, kind: "apps_launch", detail: { sessionId, bundleId } });
      }
      recordAction(ctx, sessionId, "apps_launch", { bundleId });
      return {
        service: "wda",
        response: jsonResponse({ sessionId, value: null }, 200, headers),
        requestSummary: { sessionId, bundleId },
        responseSummary: { ok: true, kind: "apps_launch", bundleId },
        rateLimit: rateMeta,
      };
    }

    if (req.method === "GET" && actionPath === "/screenshot") {
      recordAction(ctx, sessionId, "screenshot");
      return {
        service: "wda",
        response: jsonResponse({ sessionId, value: VALID_1X1_PNG_BASE64 }, 200, headers),
        responseSummary: { ok: true, kind: "screenshot", bytes: 67 },
        rateLimit: rateMeta,
      };
    }
  }

  return {
    service: "wda",
    response: jsonResponse(
      { value: { error: "unknown command", message: `Unhandled WDA route ${req.method} ${subPath}` } },
      404,
      headers,
    ),
    rateLimit: rateMeta,
  };
}
