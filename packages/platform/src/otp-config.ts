import type { Env } from "./env.ts";
import { resolveSenderLine } from "@thenetwork/blooio";

/** The OTP provider name as written in env, read the way an operator means it. */
export function otpProviderName(env: Env): string | undefined {
  return env.OTP_PROVIDER?.trim().toLowerCase() || undefined;
}

export function otpCredential(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

/** Provider-specific deployed requirements. Does not send or read credentials from anywhere else. */
export function otpConfigProblems(env: Env): string[] {
  if (otpProviderName(env) === "twilio") return ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"].filter(k => !otpCredential(env[k]));
  if (otpProviderName(env) !== "blooio") return ["OTP_PROVIDER=twilio or blooio"];
  const missing = otpCredential(env.BLOOIO_API_KEY) ? [] : ["BLOOIO_API_KEY"];
  try { if (!resolveSenderLine(env)) missing.push("BLOOIO_FROM"); } catch { missing.push("valid matching BLOOIO_FROM/BLOOIO_FROM_NUMBER"); }
  return missing;
}

