/**
 * Privacy-Preserving Age-Assurance Loopback Digital Twin (Issue #1684).
 *
 * Emulates zero-retention age-assurance providers (on-device facial estimation, carrier/telco age,
 * verified school-domain/guardian attestation, Yoti/k-ID zero-storage tokens). Strictly refuses
 * any payload carrying raw government ID images or biometric templates (IL BIPA / TX CUBI /
 * NY SAFE for Kids / NYCDPA / COPPA) and signs short-lived age-band tokens with HMAC-SHA256.
 *
 * Routes under /mock/age-assurance/*:
 * - POST /mock/age-assurance/attest        Issue signed zero-retention age-band attestation token
 * - POST /mock/age-assurance/verify        Verify signed token (HMAC, Clock expiry, single-use nonce)
 * - GET  /mock/age-assurance/attestations  List issued token metadata (zero raw PII/biometrics)
 */

import {
  ageBandFromBirthDate,
  assertZeroBiometricRetention,
  BiometricRetentionProhibitedError,
  hashSubjectId,
  signAgeAssuranceToken,
  verifyAgeAssuranceSignature,
  type AgeAssuranceMethod,
  type SignedAgeAssuranceToken,
  type VerifiedAgeBand,
} from "../../../platform/src/age-assurance.ts";
import {
  jsonResponse,
  parseJsonBody,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type { MockSessionState } from "../state.ts";

export const AGE_ASSURANCE_TWIN_SECRET = "mock-age-assurance-zero-retention-secret-32b";
const TOKEN_TTL_MS = 15 * 60_000;

const ALLOWED_METHODS = new Set<AgeAssuranceMethod>([
  "on_device_facial_estimation",
  "carrier_telco_age",
  "school_domain_guardian",
  "yoti_kid_zero_storage",
]);

const ALLOWED_BANDS = new Set<VerifiedAgeBand>(["under_13", "minor_13_17", "adult_18_plus"]);

export function summarizeAgeAssuranceState(state: MockSessionState): Record<string, unknown> {
  const st = state.ageAssurance;
  return {
    attestations: [...st.attestations.values()].map((t) => ({
      tokenId: t.tokenId,
      method: t.method,
      ageBand: t.ageBand,
      assuranceLevel: t.assuranceLevel,
      issuedAtMs: t.issuedAtMs,
      expiresAtMs: t.expiresAtMs,
    })),
    consumedNonces: st.consumedNonces.size,
    rejectedBiometricPayloads: st.rejectedBiometricPayloads,
  };
}

export async function handleAgeAssuranceRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/age-assurance")) return null;

  const sub = path.slice("/mock/age-assurance".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.ageAssurance;

  if (sub === "/attestations" && method === "GET") {
    return {
      service: "age_assurance",
      response: jsonResponse({
        ok: true,
        ...summarizeAgeAssuranceState(ctx.state),
      }),
    };
  }

  if (sub === "/attest" && method === "POST") {
    const body = await parseJsonBody(req);
    try {
      assertZeroBiometricRetention(body);
    } catch (err) {
      if (err instanceof BiometricRetentionProhibitedError) {
        st.rejectedBiometricPayloads += 1;
        return {
          service: "age_assurance",
          response: jsonResponse(
            { ok: false, code: err.code, error: err.message },
            400,
          ),
          responseSummary: { code: err.code },
        };
      }
      throw err;
    }

    const subjectId = strField(body, "subjectId").trim();
    const rawMethod = strField(body, "method", "yoti_kid_zero_storage").trim() as AgeAssuranceMethod;
    if (!subjectId) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "SUBJECT_REQUIRED", error: "subjectId is required." }, 400),
      };
    }
    if (!ALLOWED_METHODS.has(rawMethod)) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "UNSUPPORTED_METHOD", error: `Unsupported method ${rawMethod}` }, 400),
      };
    }

    const claimedBirthDate = strField(body, "claimedBirthDate").trim() || undefined;
    const rawBand = strField(body, "claimedAgeBand").trim() as VerifiedAgeBand;
    const derivedBand = claimedBirthDate ? ageBandFromBirthDate(claimedBirthDate, nowMs) : null;
    // A supplied birth date that does not derive a band (nonexistent, future
    // or implausible) is invalid age input, not a cue to fall back to the
    // claimed band: otherwise an adult band rides along with a birth date
    // the twin itself refuses to read.
    const ageBand = claimedBirthDate ? derivedBand : (ALLOWED_BANDS.has(rawBand) ? rawBand : null);
    if (!ageBand) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "INVALID_AGE_INPUT", error: "Valid claimedBirthDate or claimedAgeBand is required." }, 400),
      };
    }

    const tokenId = ctx.registry.nextId(ctx.state, "ageatt");
    const nonce = ctx.registry.nextId(ctx.state, "agenonce");
    const token = signAgeAssuranceToken(
      {
        tokenId,
        provider: "mock_age_assurance_zero_retention",
        method: rawMethod,
        subjectHash: hashSubjectId(subjectId),
        ageBand,
        assuranceLevel: rawMethod === "school_domain_guardian" ? "medium" : "high",
        issuedAtMs: nowMs,
        expiresAtMs: nowMs + TOKEN_TTL_MS,
        nonce,
        ...(claimedBirthDate ? { birthDateExact: claimedBirthDate } : {}),
      },
      AGE_ASSURANCE_TWIN_SECRET,
    );
    st.attestations.set(tokenId, token);

    return {
      service: "age_assurance",
      response: jsonResponse({ ok: true, token }, 201),
      responseSummary: { tokenId, ageBand, method: rawMethod },
    };
  }

  if (sub === "/verify" && method === "POST") {
    const body = await parseJsonBody(req);
    try {
      assertZeroBiometricRetention(body);
    } catch (err) {
      if (err instanceof BiometricRetentionProhibitedError) {
        st.rejectedBiometricPayloads += 1;
        return {
          service: "age_assurance",
          response: jsonResponse({ ok: false, code: err.code, error: err.message }, 400),
        };
      }
      throw err;
    }

    const token = body.token as SignedAgeAssuranceToken | undefined;
    if (!token || typeof token !== "object" || typeof token.signature !== "string") {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "TOKEN_REQUIRED", error: "Signed token is required." }, 400),
      };
    }

    if (!verifyAgeAssuranceSignature(token, AGE_ASSURANCE_TWIN_SECRET)) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "INVALID_SIGNATURE", reason: "invalid_signature" }, 401),
      };
    }
    if (nowMs > token.expiresAtMs || token.issuedAtMs > nowMs + 60_000) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "TOKEN_EXPIRED", reason: "token_expired" }, 401),
      };
    }
    if (st.consumedNonces.has(token.nonce)) {
      return {
        service: "age_assurance",
        response: jsonResponse({ ok: false, code: "TOKEN_REPLAYED", reason: "token_replayed" }, 409),
      };
    }

    st.consumedNonces.add(token.nonce);
    return {
      service: "age_assurance",
      response: jsonResponse({
        ok: true,
        verified: true,
        ageBand: token.ageBand,
        canJoinPlatform: token.ageBand !== "under_13",
        isMinorBand: token.ageBand !== "adult_18_plus",
      }),
      responseSummary: { tokenId: token.tokenId, ageBand: token.ageBand },
    };
  }

  return {
    service: "age_assurance",
    response: jsonResponse({ ok: false, error: `Unhandled age_assurance route ${method} ${path}` }, 404),
  };
}
