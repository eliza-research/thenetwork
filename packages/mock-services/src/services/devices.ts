/**
 * Tier-2 Hardware Device (WebDriverAgent / iOS & ADB HTTP Bridge) Digital Twin.
 *
 * Wire-compatible with `apps/marketing/src/devices/bridge.ts`:
 * - GET  /wda/status
 * - POST /wda/session
 * - GET  /wda/session/:sid/wda/batteryInfo
 * - POST /wda/session/:sid/wda/tap/0
 * - POST /wda/session/:sid/wda/keys
 * - POST /wda/session/:sid/wda/apps/launch
 * - GET  /wda/session/:sid/screenshot
 * - GET  /wda/adb/devices
 * - POST /wda/adb/:serial/action
 * - POST /_mock/devices/telemetry (inject low battery, thermal spike, or CAPTCHA challenge!)
 */

import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export interface TwinDeviceRecord {
  serial: string;
  platform: "ios" | "android";
  model: string;
  batteryPct: number;
  tempC: number;
  charging: boolean;
  online: boolean;
  captchaActive: boolean;
  lastBundleOrPackage: string;
  actionLog: Array<{ atMs: number; kind: string; detail: Record<string, unknown> }>;
}

export interface DevicesTwinState {
  devices: Map<string, TwinDeviceRecord>;
  wdaSessions: Map<string, string>;
}

const devicesStates = new WeakMap<MockSessionState, DevicesTwinState>();

export function createDevicesTwinState(): DevicesTwinState {
  const devices = new Map<string, TwinDeviceRecord>();
  devices.set("IOS-TWIN-0001", {
    serial: "IOS-TWIN-0001",
    platform: "ios",
    model: "iPhone16,1",
    batteryPct: 86,
    tempC: 31.2,
    charging: true,
    online: true,
    captchaActive: false,
    lastBundleOrPackage: "com.apple.mobilesafari",
    actionLog: [],
  });
  devices.set("ANDROID-TWIN-0001", {
    serial: "ANDROID-TWIN-0001",
    platform: "android",
    model: "Pixel_9",
    batteryPct: 82,
    tempC: 32.0,
    charging: true,
    online: true,
    captchaActive: false,
    lastBundleOrPackage: "com.android.chrome",
    actionLog: [],
  });
  return { devices, wdaSessions: new Map() };
}

export function getDevicesTwinState(state: MockSessionState): DevicesTwinState {
  const attached = (state as { devicesState?: DevicesTwinState }).devicesState;
  if (attached) return attached;
  let s = devicesStates.get(state);
  if (!s) {
    s = createDevicesTwinState();
    devicesStates.set(state, s);
  }
  return s;
}

export function summarizeDevicesState(state: MockSessionState): Record<string, unknown> {
  const st = getDevicesTwinState(state);
  return {
    devices: [...st.devices.values()],
    activeWdaSessions: st.wdaSessions.size,
  };
}

// Minimal valid 1x1 transparent PNG (base64) for deterministic WDA/ADB screenshots.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export async function handleDevicesRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();
  const st = getDevicesTwinState(ctx.state);

  if (path === "/_mock/devices/telemetry" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const serial = strField(body, "serial", "IOS-TWIN-0001");
    const dev = st.devices.get(serial);
    if (!dev) {
      return { service: "ops", response: jsonResponse({ ok: false, error: `Device ${serial} not found` }, 404) };
    }
    if (typeof body.batteryPct === "number") dev.batteryPct = Math.max(0, Math.min(100, Math.round(body.batteryPct)));
    if (typeof body.tempC === "number") dev.tempC = Number(body.tempC.toFixed(1));
    if (typeof body.charging === "boolean") dev.charging = body.charging;
    if (typeof body.online === "boolean") dev.online = body.online;
    if (typeof body.captchaActive === "boolean") dev.captchaActive = body.captchaActive;
    return { service: "ops", response: jsonResponse({ ok: true, device: dev }, 200) };
  }

  if (!path.startsWith("/wda/")) return null;
  const subPath = path.slice("/wda".length) || "/";
  const ios = st.devices.get("IOS-TWIN-0001")!;

  if (req.method === "GET" && subPath === "/status") {
    return {
      service: "ops",
      response: jsonResponse({
        value: {
          state: ios.online ? "success" : "offline",
          os: { name: "iOS", version: "18.2" },
          ios: { ip: "127.0.0.1" },
          ready: ios.online,
          battery: { level: Number((ios.batteryPct / 100).toFixed(2)), state: ios.charging ? 2 : 1 },
          temperatureC: ios.tempC,
          challenge_required: ios.captchaActive,
        },
        sessionId: [...st.wdaSessions.keys()][0] ?? null,
      }),
    };
  }

  if (req.method === "POST" && subPath === "/session") {
    const sid = ctx.registry.nextId(ctx.state, "wda_sess");
    st.wdaSessions.set(sid, ios.serial);
    return {
      service: "ops",
      response: jsonResponse({ value: { sessionId: sid, capabilities: { device: "iphone" } }, sessionId: sid }),
      responseSummary: { sessionId: sid },
    };
  }

  const wdaSessionMatch = /^\/session\/([^/]+)(\/.*)$/.exec(subPath);
  if (wdaSessionMatch) {
    const sid = decodeURIComponent(wdaSessionMatch[1]!);
    const actionPath = wdaSessionMatch[2]!;
    const serial = st.wdaSessions.get(sid) ?? ios.serial;
    const dev = st.devices.get(serial) ?? ios;

    if (req.method === "GET" && actionPath === "/wda/batteryInfo") {
      return {
        service: "ops",
        response: jsonResponse({
          value: { level: Number((dev.batteryPct / 100).toFixed(2)), state: dev.charging ? 2 : 1, temperatureC: dev.tempC },
          sessionId: sid,
        }),
      };
    }

    if (req.method === "GET" && actionPath === "/screenshot") {
      return {
        service: "ops",
        response: jsonResponse({ value: TINY_PNG_BASE64, sessionId: sid }),
      };
    }

    if (dev.captchaActive) {
      return {
        service: "ops",
        response: jsonResponse(
          { value: { error: "captcha_challenge", message: "Human takeover required: CAPTCHA active on device" }, challenge_required: true },
          403,
        ),
        chaosApplied: "device_captcha_active",
      };
    }

    const body = req.method === "POST" ? await parseJsonBody(req) : {};
    if (req.method === "POST" && actionPath === "/wda/tap/0") {
      const detail = { x: numField(body, "x", 0), y: numField(body, "y", 0) };
      dev.actionLog.push({ atMs: nowMs, kind: "wda_tap", detail });
      return { service: "ops", response: jsonResponse({ value: null, sessionId: sid }), requestSummary: detail };
    }
    if (req.method === "POST" && actionPath === "/wda/keys") {
      const detail = { value: body.value ?? [] };
      dev.actionLog.push({ atMs: nowMs, kind: "wda_type", detail });
      return { service: "ops", response: jsonResponse({ value: null, sessionId: sid }) };
    }
    if (req.method === "POST" && actionPath === "/wda/apps/launch") {
      const bundleId = strField(body, "bundleId", "com.apple.mobilesafari");
      dev.lastBundleOrPackage = bundleId;
      dev.actionLog.push({ atMs: nowMs, kind: "wda_launch", detail: { bundleId } });
      return { service: "ops", response: jsonResponse({ value: { bundleId }, sessionId: sid }) };
    }
  }

  // ---- ADB HTTP Mirror Endpoints ----
  if (req.method === "GET" && subPath === "/adb/devices") {
    const androids = [...st.devices.values()].filter((d) => d.platform === "android");
    return { service: "ops", response: jsonResponse({ devices: androids }) };
  }

  const adbActionMatch = /^\/adb\/([^/]+)\/action$/.exec(subPath);
  if (req.method === "POST" && adbActionMatch) {
    const serial = decodeURIComponent(adbActionMatch[1]!);
    const dev = st.devices.get(serial);
    if (!dev) {
      return { service: "ops", response: jsonResponse({ error: `ADB device ${serial} not found` }, 404) };
    }
    if (dev.captchaActive) {
      return {
        service: "ops",
        response: jsonResponse({ ok: false, status: "needs_takeover", challenge_required: true }, 403),
        chaosApplied: "device_captcha_active",
      };
    }
    const body = await parseJsonBody(req);
    const kind = strField(body, "kind", "tap");
    dev.actionLog.push({ atMs: nowMs, kind, detail: body });
    return { service: "ops", response: jsonResponse({ ok: true, serial, kind, batteryPct: dev.batteryPct, tempC: dev.tempC }) };
  }

  return {
    service: "ops",
    response: jsonResponse({ error: `Unhandled devices route ${req.method} ${subPath}` }, 404),
  };
}
