import type { Env } from "./env.ts";
import { resolveSenderLine } from "@thenetwork/blooio";

export function otpCredential(value: string | undefined): string | undefined {
  // Env values copied from a secret file often carry surrounding whitespace or a trailing
  // newline; the provider would reject the padded credential, so hand back the trimmed one.
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Provider-specific deployed requirements. Does not send or read credentials from anywhere else. */
export function otpConfigProblems(env: Env): string[] {
  if (env.OTP_PROVIDER === "twilio") return ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"].filter(k => !otpCredential(env[k]));
  if (env.OTP_PROVIDER !== "blooio") return ["OTP_PROVIDER=twilio or blooio"];
  const missing = otpCredential(env.BLOOIO_API_KEY) ? [] : ["BLOOIO_API_KEY"];
  try { if (!resolveSenderLine(env)) missing.push("BLOOIO_FROM"); } catch { missing.push("valid matching BLOOIO_FROM/BLOOIO_FROM_NUMBER"); }
  return missing;
}

