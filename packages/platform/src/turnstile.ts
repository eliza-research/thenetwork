// Cloudflare Turnstile in front of the OTP send (platform plan 3.2). Free; fights SMS pumping.
// Required outside dev: createPublicApi refuses to start without a verifier there.
import { resolveDevLoopbackUrl } from "../../core/src/dev-loopback.ts";
import { readCappedText } from "./body.ts";
import { devShortcutsAllowed, type Env } from "./env.ts";

export interface TurnstileVerifier {
  verify(token: string | undefined, ip: string, hostnames?: readonly string[], expectedAction?: string): Promise<boolean>;
}

export const TURNSTILE_TIMEOUT_MS = 3_000;
/** A siteverify answer is a few fields; a bigger body is not one, and is never read whole. */
export const TURNSTILE_MAX_RESPONSE_BYTES = 16_384;
const TURNSTILE_DEFAULT_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export class CloudflareTurnstile implements TurnstileVerifier {
  private readonly verifyUrl: string;
  constructor(
    private readonly secret: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = TURNSTILE_TIMEOUT_MS,
    verifyUrl?: string,
  ) {
    this.verifyUrl = verifyUrl ?? resolveDevLoopbackUrl(process.env.TURNSTILE_VERIFY_URL, TURNSTILE_DEFAULT_VERIFY_URL, process.env);
  }
  async verify(token: string | undefined, ip: string, hostnames?: readonly string[], expectedAction?: string) {
    if (!token || token.length > 2048) return false;
    const body = new URLSearchParams({ secret: this.secret, response: token });
    if (ip && ip !== "unknown") body.set("remoteip", ip);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("turnstile timeout")), this.timeoutMs); });
      const call = (async () => {
        const res = await this.fetchFn(this.verifyUrl, { method: "POST", redirect: "error", body, signal: AbortSignal.timeout(this.timeoutMs) });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { success: false } as { success?: boolean; hostname?: string; action?: string };
        }
        const text = await readCappedText(res, TURNSTILE_MAX_RESPONSE_BYTES);
        if (text === "too_large") return { success: false } as { success?: boolean; hostname?: string; action?: string };
        return JSON.parse(text) as { success?: boolean; hostname?: string; action?: string };
      })();
      const r = await Promise.race([call, timeout]);
      if (r.success !== true) return false;
      const normHost = (h: string) => h.trim().toLowerCase().replace(/\.$/, "");
      if (hostnames?.length && !(typeof r.hostname === "string" && hostnames.map(normHost).includes(normHost(r.hostname)))) return false;
      if (expectedAction && (typeof r.action !== "string" || r.action !== expectedAction)) return false;
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class DevTurnstileBypass implements TurnstileVerifier {
  constructor(env: Env = process.env) {
    if (!devShortcutsAllowed(env)) throw new Error("the Turnstile bypass is refused in production and outside PLATFORM_ENV=dev");
  }
  async verify() { return true; }
}

/** True when PLATFORM_DEV_BYPASS_TURNSTILE=1 is requested in declared dev. Refused outside dev. */
export function devTurnstileBypassFromEnv(env: Env = process.env): boolean {
  const raw = env.PLATFORM_DEV_BYPASS_TURNSTILE;
  if (!raw) return false;
  if (raw !== "1") throw new Error('PLATFORM_DEV_BYPASS_TURNSTILE must be "1" or unset');
  if (!devShortcutsAllowed(env)) throw new Error("PLATFORM_DEV_BYPASS_TURNSTILE is refused in production and outside PLATFORM_ENV=dev");
  return true;
}

export function turnstileFromEnv(env: Env = process.env): TurnstileVerifier {
  if (devTurnstileBypassFromEnv(env)) return new DevTurnstileBypass(env);
  const verifyUrl = resolveDevLoopbackUrl(env.TURNSTILE_VERIFY_URL, TURNSTILE_DEFAULT_VERIFY_URL, env);
  return env.TURNSTILE_SECRET_KEY ? new CloudflareTurnstile(env.TURNSTILE_SECRET_KEY, fetch, TURNSTILE_TIMEOUT_MS, verifyUrl) : new DevTurnstileBypass(env);
}
