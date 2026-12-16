import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

const VALID_ADB_ACTION_KINDS = new Set([
  "tap",
  "text",
  "swipe",
  "launch_app",
  "screenshot",
  "ui_dump",
  "scrcpy_cmd",
  "keyevent",
  "back",
  "home",
]);

const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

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
    const kind = strField(body, "kind").trim().toLowerCase() || "tap";
    if (!VALID_ADB_ACTION_KINDS.has(kind)) {
      return {
        service: "devices",
        response: jsonResponse(
          { ok: false, error: "invalid_action_kind", message: `Unsupported ADB action kind '${kind}'` },
          400,
        ),
      };
    }

    if (kind === "tap") {
      if (body.x !== undefined && (typeof body.x !== "number" || !Number.isFinite(body.x) || body.x < 0)) {
        return { service: "devices", response: jsonResponse({ ok: false, error: "invalid_coordinates", message: "tap x must be a non-negative finite number" }, 400) };
      }
      if (body.y !== undefined && (typeof body.y !== "number" || !Number.isFinite(body.y) || body.y < 0)) {
        return { service: "devices", response: jsonResponse({ ok: false, error: "invalid_coordinates", message: "tap y must be a non-negative finite number" }, 400) };
      }
    } else if (kind === "swipe") {
      for (const coord of ["x1", "y1", "x2", "y2"] as const) {
        if (body[coord] !== undefined && (typeof body[coord] !== "number" || !Number.isFinite(body[coord] as number))) {
          return {
            service: "devices",
            response: jsonResponse({ ok: false, error: "invalid_coordinates", message: `swipe ${coord} must be a finite number` }, 400),
          };
        }
      }
    } else if (kind === "text") {
      if (typeof body.text !== "string" || body.text.length === 0) {
        return {
          service: "devices",
          response: jsonResponse({ ok: false, error: "missing_text", message: "text action requires a non-empty string 'text'" }, 400),
        };
      }
    } else if (kind === "launch_app") {
      const pkg =
        strField(body, "package").trim() ||
        strField(body, "packageName").trim() ||
        strField(body, "bundleId").trim();
      if (!pkg) {
        return {
          service: "devices",
          response: jsonResponse({ ok: false, error: "missing_package", message: "launch_app requires 'package', 'packageName', or 'bundleId'" }, 400),
        };
      }
      dev.lastBundleOrPackage = pkg;
    } else if (kind === "keyevent") {
      const key = body.key ?? body.keyCode ?? body.code;
      const named = typeof key === "string" && key.trim().length > 0;
      const coded = typeof key === "number" && Number.isFinite(key);
      if (!named && !coded) {
        return {
          service: "devices",
          response: jsonResponse({ ok: false, error: "missing_key", message: "keyevent action requires a non-empty 'key', 'keyCode' or 'code'" }, 400),
        };
      }
    } else if (kind === "scrcpy_cmd") {
      const cmd = strField(body, "cmd").trim() || strField(body, "command").trim();
      if (!cmd) {
        return {
          service: "devices",
          response: jsonResponse({ ok: false, error: "missing_command", message: "scrcpy_cmd action requires a non-empty 'cmd' or 'command'" }, 400),
        };
      }
    }

    dev.actionLog.push({ atMs: nowMs, kind, detail: body });
    const extra: Record<string, unknown> = {};
    if (kind === "screenshot") {
      extra.screenshotBase64 = VALID_1X1_PNG_BASE64;
    } else if (kind === "ui_dump") {
      extra.xml = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"><node index="0" class="android.widget.FrameLayout" package="${dev.lastBundleOrPackage}" /></hierarchy>`;
    } else if (kind === "launch_app") {
      extra.package = dev.lastBundleOrPackage;
    }
    return {
      service: "devices",
      response: jsonResponse({
        ok: true,
        serial,
        kind,
        batteryPct: dev.batteryPct,
        tempC: dev.tempC,
        lastBundleOrPackage: dev.lastBundleOrPackage,
        ...extra,
      }),
    };
  }

  return {
    service: "devices",
    response: jsonResponse({ error: `Unhandled devices route ${req.method} ${subPath}` }, 404),
  };
}
