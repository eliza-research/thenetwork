import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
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
  return { devices };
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
    activeWdaSessions: state.wda.sessions.size,
    wdaSessions: [...state.wda.sessions.values()],
    wdaActions: state.wda.actions.length,
    wdaBatteryLevel: state.wda.batteryLevel,
  };
}

export async function handleDevicesRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();
  const st = getDevicesTwinState(ctx.state);

  if (path === "/_mock/devices/telemetry" && req.method === "GET") {
    const serial = url.searchParams.get("serial")?.trim();
    if (serial) {
      const dev = st.devices.get(serial);
      if (!dev) {
        return { service: "devices", response: jsonResponse({ ok: false, error: `Device ${serial} not found` }, 404) };
      }
      return { service: "devices", response: jsonResponse({ ok: true, device: dev, wdaBatteryLevel: ctx.state.wda.batteryLevel }, 200) };
    }
    return {
      service: "devices",
      response: jsonResponse({ ok: true, devices: [...st.devices.values()], wdaBatteryLevel: ctx.state.wda.batteryLevel }, 200),
    };
  }

  if (path === "/_mock/devices/telemetry" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const serial = strField(body, "serial") || (strField(body, "platform").toLowerCase() === "android" ? "ANDROID-TWIN-0001" : "IOS-TWIN-0001");
    const dev = st.devices.get(serial);
    if (!dev) {
      return { service: "devices", response: jsonResponse({ ok: false, error: `Device ${serial} not found` }, 404) };
    }
    if (typeof body.batteryPct === "number") {
      dev.batteryPct = Math.max(0, Math.min(100, Math.round(body.batteryPct)));
    }
    if (typeof body.tempC === "number") {
      dev.tempC = Number(body.tempC.toFixed(1));
    }
    if (typeof body.charging === "boolean") {
      dev.charging = body.charging;
    }
    if (typeof body.online === "boolean") {
      dev.online = body.online;
    }
    if (typeof body.captchaActive === "boolean") {
      dev.captchaActive = body.captchaActive;
    }
    if (dev.platform === "ios") {
      ctx.state.wda.batteryLevel = Number((dev.batteryPct / 100).toFixed(2));
    }
    return {
      service: "devices",
      response: jsonResponse({ ok: true, device: dev, wdaBatteryLevel: ctx.state.wda.batteryLevel }, 200),
    };
  }

  if (!path.startsWith("/wda/adb/")) return null;
  const subPath = path.slice("/wda".length) || "/";

  if (req.method === "GET" && subPath === "/adb/devices") {
    const androids = [...st.devices.values()].filter((d) => d.platform === "android");
    return { service: "devices", response: jsonResponse({ devices: androids }) };
  }

  const adbActionMatch = /^\/adb\/([^/]+)\/action$/.exec(subPath);
  if (req.method === "POST" && adbActionMatch) {
    const serial = decodeURIComponent(adbActionMatch[1]!);
    const dev = st.devices.get(serial);
    if (!dev) {
      return { service: "devices", response: jsonResponse({ error: `ADB device ${serial} not found` }, 404) };
    }
    if (!dev.online) {
      return { service: "devices", response: jsonResponse({ ok: false, error: "device_offline" }, 503) };
    }
    if (dev.captchaActive) {
      return {
        service: "devices",
        response: jsonResponse({ ok: false, status: "needs_takeover", challenge_required: true }, 403),
        chaosApplied: "device_captcha_active",
      };
    }
    const body = await parseJsonBody(req);
    const kind = strField(body, "kind", "tap");
    dev.actionLog.push({ atMs: nowMs, kind, detail: body });
    return { service: "devices", response: jsonResponse({ ok: true, serial, kind, batteryPct: dev.batteryPct, tempC: dev.tempC }) };
  }

  return {
    service: "devices",
    response: jsonResponse({ error: `Unhandled devices route ${req.method} ${subPath}` }, 404),
  };
}
