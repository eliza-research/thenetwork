import type { Env } from "./env.ts";
import { resolveSenderLine } from "@thenetwork/blooio";

/** Provider-specific deployed requirements. Does not send or read credentials from anywhere else. */
export function otpConfigProblems(env: Env): string[] {
  const provider = env.OTP_PROVIDER?.trim().toLowerCase();
  const missing = (keys: string[]) => keys.filter(k => !env[k]?.trim());
  if (provider === "twilio") return missing(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"]);
  if (provider !== "blooio") return ["OTP_PROVIDER=twilio or blooio"];
  const out = missing(["BLOOIO_API_KEY"]);
  try { if (!resolveSenderLine(env)) out.push("BLOOIO_FROM"); } catch { out.push("valid matching BLOOIO_FROM/BLOOIO_FROM_NUMBER"); }
  return out;
}
