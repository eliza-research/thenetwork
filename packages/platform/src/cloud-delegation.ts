import { randomUUID } from "node:crypto";
import { devLoopbackOrigin, devLoopbackUrl, isSimulationLoopbackAllowed, type DevLoopbackEnv } from "../../core/src/dev-loopback.ts";
import {
  NETWORK_LOGIN_PATH,
  networkTarget,
  parseNetworkDelegation,
  type NetworkDelegation,
  type NetworkLoginApp,
  type NetworkLoginRealm,
} from "../../core/src/svc/network-delegation.ts";
import { SVC_MIN_SECRET, svcSign } from "../../core/src/svc/svc-auth.ts";
import { readCapped } from "./body.ts";

const secretEncoder = new TextEncoder();

function isWellFormedDelegationProof(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("ensd_") || value.length <= 5 || value.length > 12_000) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function isExplicitCloudDenial(status: number, value: Record<string, unknown>): boolean {
  return status === 403 && value.ok === false && value.code === undefined;
}

function resolveCloudDelegationApiBase(raw: string | undefined, env: DevLoopbackEnv): string {
  const exactOrigin = devLoopbackOrigin(raw, env);
  if (exactOrigin) return exactOrigin;
  if (isSimulationLoopbackAllowed(env)) {
    const loopbackWithPath = devLoopbackUrl(raw, env);
    if (loopbackWithPath) {
      const parsed = new URL(loopbackWithPath);
      if (parsed.pathname === "/" || parsed.pathname === "/cloud") {
        return loopbackWithPath;
      }
    }
  }
  return "https://api.eliza.app";
}

export function productionCloudDelegation(o: {
  secret: string;
  now: () => number;
  realm?: NetworkLoginRealm;
  fetch?: typeof fetch;
  env?: DevLoopbackEnv;
  apiOrigin?: string;
}) {
  if (typeof o.secret !== "string" || secretEncoder.encode(o.secret).length < SVC_MIN_SECRET) {
    throw new Error("Cloud delegation requires the existing service authority");
  }
  const env = o.env ?? process.env;
  const apiOrigin = resolveCloudDelegationApiBase(
    o.apiOrigin ?? env.NETWORK_CLOUD_AUTH_API_ORIGIN ?? env.NETWORK_CLOUD_DELIVERY_ORIGIN,
    env,
  );
  async function post(app: NetworkLoginApp, action: "exchange" | "validate", fields: Record<string, unknown>) {
    const nowMs = o.now();
    if (!Number.isSafeInteger(nowMs)) {
      throw new Error("Cloud delegation response unavailable");
    }
    const target = networkTarget(app, o.realm ?? "canonical");
    const path = `${NETWORK_LOGIN_PATH}/${action}`;
    const body = JSON.stringify({ target, ...fields });
    const response = await (o.fetch ?? fetch)(
      new Request(`${apiOrigin}${path}`, {
        method: "POST",
        body,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
        headers: {
          "Content-Type": "application/json",
          origin: target.origin,
          ...(await svcSign(o.secret, {
            method: "POST",
            path,
            id: randomUUID(),
            body,
            nowS: Math.floor(nowMs / 1000),
          })),
        },
      }),
    );
    const bytes = await readCapped(response, 16 * 1024);
    if (bytes === "too_large" || response.redirected) {
      throw new Error("Cloud delegation response unavailable");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new Error("Cloud delegation response unavailable");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Cloud delegation response unavailable");
    }
    return { response, value: parsed as Record<string, unknown> };
  }
  return {
    async exchange(
      app: NetworkLoginApp,
      code: string,
      codeVerifier: string,
    ): Promise<(NetworkDelegation & { proof: string }) | undefined> {
      const { response, value } = await post(app, "exchange", { code, codeVerifier });
      if (isExplicitCloudDenial(response.status, value)) return undefined;
      if (!response.ok) throw new Error("Cloud delegation response unavailable");
      if (value.ok === true && (value.identity === null || value.identity === undefined)) {
        throw new Error("Cloud delegation response unavailable");
      }
      const identity = parseNetworkDelegation(value.identity, networkTarget(app, o.realm ?? "canonical"), o.now());
      if (!identity || !isWellFormedDelegationProof(value.proof)) return undefined;
      return { ...identity, proof: value.proof };
    },
    async validate(app: NetworkLoginApp, stored: Record<string, unknown>): Promise<"valid" | "invalid" | "unavailable"> {
      try {
        if (!stored || typeof stored !== "object" || Array.isArray(stored)) return "invalid";
        const target = networkTarget(app, o.realm ?? "canonical");
        const identity = parseNetworkDelegation(stored.identity, target, o.now());
        if (!identity || !isWellFormedDelegationProof(stored.proof)) return "invalid";
        const { response, value } = await post(app, "validate", { proof: stored.proof });
        if (isExplicitCloudDenial(response.status, value)) return "invalid";
        if (!response.ok || value.ok !== true) return "unavailable";
        const afterNow = o.now();
        const stillLiveStored = parseNetworkDelegation(stored.identity, target, afterNow);
        if (!stillLiveStored) return "invalid";
        const current = parseNetworkDelegation(value.identity, target, afterNow);
        if (!current) return "unavailable";
        return Object.keys(stillLiveStored).every(
          (key) => current[key as keyof NetworkDelegation] === stillLiveStored[key as keyof NetworkDelegation],
        )
          ? "valid"
          : "invalid";
      } catch {
        return "unavailable";
      }
    },
  };
}
