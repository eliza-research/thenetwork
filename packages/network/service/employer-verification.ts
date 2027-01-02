// Self-serve employer work-email domain OTP verification for peon.biz (career).
//
// Rejects free consumer / disposable email domains, verifies that the hiring manager's
// work email domain matches their company domain, issues a time-bounded single-use 6-digit
// OTP over the existing WorkEmailTransport seam, and grants `career:verified` upon confirmation.
// Manual staff verification (`POST /employers/:memberId/verify`) remains intact alongside this flow.
import { randomInt, randomUUID } from "node:crypto";
import { HOUR, isCareerDomain, MINUTE, type AppId, type MemberId } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { keyedHash, safeEqual } from "@thenetwork/platform/phone";
import { careerCompanyKey } from "../../engine/src/packs/career/schema.ts";
import { verifyEmployer } from "./postings.ts";
import type { WorkEmailTransport } from "./work-comms.ts";

export const EMPLOYER_OTP_TTL_MS = 15 * MINUTE;
export const EMPLOYER_OTP_MAX_ATTEMPTS = 5;
export const EMPLOYER_OTP_HOURLY_LIMIT = 5;

/** Free consumer, webmail, and disposable domains refused for employer domain verification. */
export const FREE_CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.ca",
  "yahoo.fr",
  "yahoo.de",
  "yahoo.co.jp",
  "ymail.com",
  "rocketmail.com",
  "outlook.com",
  "outlook.co.uk",
  "hotmail.com",
  "hotmail.co.uk",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "aol.com",
  "zoho.com",
  "zohomail.com",
  "gmx.com",
  "gmx.net",
  "gmx.de",
  "web.de",
  "mail.com",
  "fastmail.com",
  "fastmail.fm",
  "hey.com",
  "tutanota.com",
  "tuta.io",
  "tuta.com",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "qq.com",
  "163.com",
  "126.com",
  "duck.com",
  "mailinator.com",
  "guerrillamail.com",
  "tempmail.com",
  "yopmail.com",
  "trashmail.com",
  "10minutemail.com",
  "sharklasers.com",
]);

const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "co.jp", "ne.jp", "or.jp",
  "co.nz", "co.kr", "co.in", "com.br", "com.mx", "com.sg", "com.cn", "com.hk", "com.tw", "co.il", "co.za",
]);

const COMPANY_SUFFIXES: ReadonlySet<string> = new Set([
  "inc", "incorporated", "llc", "llp", "ltd", "limited", "corp", "corporation",
  "co", "company", "labs", "lab", "hq", "technologies", "technology", "tech",
  "group", "systems", "software", "ai", "io", "app", "dev", "studios", "studio",
  "ventures", "partners", "holdings", "solutions", "services", "global", "usa", "us", "the",
]);

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const SIX_DIGITS_RE = /^\d{6}$/;

export function normalizeEmailDomain(raw: string): string | undefined {
  let value = raw.trim().toLowerCase();
  if (!value) return undefined;
  value = value.replace(/^https?:\/\//, "");
  const slashIdx = value.indexOf("/");
  if (slashIdx >= 0) value = value.slice(0, slashIdx);
  const queryIdx = value.indexOf("?");
  if (queryIdx >= 0) value = value.slice(0, queryIdx);
  const hashIdx = value.indexOf("#");
  if (hashIdx >= 0) value = value.slice(0, hashIdx);
  const colonIdx = value.indexOf(":");
  if (colonIdx >= 0) value = value.slice(0, colonIdx);
  value = value.replace(/\.+$/, "").replace(/^www\./, "");
  if (value.length < 3 || value.length > 253) return undefined;
  const labels = value.split(".");
  if (labels.length < 2) return undefined;
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || !/^[a-z]{2,63}$/.test(tld)) return undefined;
  if (!labels.every(l => DOMAIN_LABEL_RE.test(l))) return undefined;
  return labels.join(".");
}

export function isFreeConsumerEmailDomain(domain: string): boolean {
  const normalized = normalizeEmailDomain(domain);
  if (!normalized) return false;
  if (FREE_CONSUMER_EMAIL_DOMAINS.has(normalized)) return true;
  for (const blocked of FREE_CONSUMER_EMAIL_DOMAINS) {
    if (normalized.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function parseStrictDnsDomain(raw: string): string | undefined {
  const value = raw.trim().toLowerCase();
  if (!value || value.length < 3 || value.length > 253) return undefined;
  if (value.endsWith(".") || !/^[a-z0-9.-]+$/.test(value)) return undefined;
  const labels = value.split(".");
  if (labels.length < 2) return undefined;
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || !/^[a-z]{2,63}$/.test(tld)) return undefined;
  if (!labels.every(l => DOMAIN_LABEL_RE.test(l))) return undefined;
  return labels.join(".");
}

export function parseWorkEmail(raw: string): { email: string; local: string; domain: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const email = raw.trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || /\s/.test(email)) return undefined;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return undefined;
  const local = email.slice(0, at);
  const rawDomain = email.slice(at + 1);
  if (!EMAIL_LOCAL_RE.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return undefined;
  }
  const domain = parseStrictDnsDomain(rawDomain);
  if (!domain) return undefined;
  return { email: `${local}@${domain}`, local, domain };
}

function registrableLabel(domain: string): string {
  const labels = domain.split(".");
  if (labels.length >= 3) {
    const suffix2 = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix2)) {
      return labels[labels.length - 3]!.replace(/-/g, "");
    }
  }
  return labels[labels.length - 2]!.replace(/-/g, "");
}

function companyDomainCandidates(company: string): string[] {
  const key = careerCompanyKey(company);
  const full = key.replace(/_/g, "");
  const tokens = key.split("_").filter(Boolean);
  const coreTokens = tokens.filter(t => !COMPANY_SUFFIXES.has(t));
  const out = new Set<string>();
  if (full.length >= 2) out.add(full);
  const core = coreTokens.join("");
  if (core.length >= 2) out.add(core);
  return [...out];
}

export type DomainMatchResult =
  | { ok: true; matchedDomain: string }
  | { ok: false; reason: "free_email_domain" | "invalid_company_domain" | "company_domain_mismatch" };

function domainMatchesCompanyName(
  company: string,
  domain: string,
): { ok: true; matchedDomain: string } | { ok: false; reason: "company_domain_mismatch" } {
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(domain)) {
    return { ok: false, reason: "company_domain_mismatch" };
  }
  const companyAsDomain = normalizeEmailDomain(company);
  if (companyAsDomain) {
    if (isFreeConsumerEmailDomain(companyAsDomain)) {
      return { ok: false, reason: "company_domain_mismatch" };
    }
    if (domain === companyAsDomain || domain.endsWith(`.${companyAsDomain}`)) {
      return { ok: true, matchedDomain: companyAsDomain };
    }
    // When the company name itself is a domain (e.g. "stripe.com"), never fall through
    // to concatenated-label matching that would accept unrelated domains like "stripecom.xyz".
    return { ok: false, reason: "company_domain_mismatch" };
  }

  const domainCore = registrableLabel(domain);
  const candidates = companyDomainCandidates(company);
  if (domainCore.length >= 2 && candidates.includes(domainCore)) {
    return { ok: true, matchedDomain: domain };
  }
  return { ok: false, reason: "company_domain_mismatch" };
}

/**
 * Verify that `emailDomain` is a corporate (non-consumer) domain matching `company`.
 * A caller-supplied `explicitCompanyDomain` can narrow matching to a specific domain or
 * parent domain, but it must ALSO match `company` — never allowing an arbitrary caller-supplied
 * domain override to mint `career:verified` for an unrelated employer.
 */
export function companyMatchesWorkEmailDomain(
  company: string,
  emailDomain: string,
  explicitCompanyDomain?: string,
): DomainMatchResult {
  const cleanEmailDomain = normalizeEmailDomain(emailDomain);
  if (!cleanEmailDomain) return { ok: false, reason: "company_domain_mismatch" };
  if (isFreeConsumerEmailDomain(cleanEmailDomain)) return { ok: false, reason: "free_email_domain" };

  if (explicitCompanyDomain !== undefined && explicitCompanyDomain.trim() !== "") {
    const cleanCompanyDomain = normalizeEmailDomain(explicitCompanyDomain);
    if (!cleanCompanyDomain) return { ok: false, reason: "invalid_company_domain" };
    if (isFreeConsumerEmailDomain(cleanCompanyDomain)) return { ok: false, reason: "free_email_domain" };
    if (!domainMatchesCompanyName(company, cleanCompanyDomain).ok) {
      return { ok: false, reason: "company_domain_mismatch" };
    }
    if (cleanEmailDomain === cleanCompanyDomain || cleanEmailDomain.endsWith(`.${cleanCompanyDomain}`)) {
      return { ok: true, matchedDomain: cleanCompanyDomain };
    }
    return { ok: false, reason: "company_domain_mismatch" };
  }

  return domainMatchesCompanyName(company, cleanEmailDomain);
}

export type EmployerVerifyStartError =
  | "invalid_company"
  | "invalid_email"
  | "free_email_domain"
  | "invalid_company_domain"
  | "company_domain_mismatch"
  | "rate_limited"
  | "email_transport_unavailable"
  | "email_send_failed";

export type EmployerVerifyStartResult =
  | { ok: true; challengeId: string; company: string; domain: string; expiresAt: number }
  | { ok: false; error: EmployerVerifyStartError };

export type EmployerVerifyConfirmError =
  | "invalid_email"
  | "invalid_code"
  | "no_pending_challenge"
  | "expired"
  | "too_many_attempts";

export type EmployerVerifyConfirmResult =
  | { ok: true; company: string; domain: string; verifiedAt: number }
  | { ok: false; error: EmployerVerifyConfirmError };

export interface EmployerEmailVerifierOptions {
  hashKey: string;
  now: () => number;
  transport?: WorkEmailTransport;
  /** Optional deterministic 6-digit generator for tests; defaults to crypto.randomInt. */
  generateCode?: () => string;
  ttlMs?: number;
  maxAttempts?: number;
  hourlyLimit?: number;
}

interface ChallengeRow {
  id: string;
  company: string;
  company_domain: string;
  email_domain: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
}

function sanitizeCompanyForEmail(company: string): string {
  // Strip bare dots that could trip strict contact/domain leak checks in outbound email text.
  return company.trim().replace(/\s+/g, " ").replace(/\./g, " ").trim().slice(0, 80) || "your company";
}

export class EmployerEmailVerifier {
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly hourlyLimit: number;
  private readonly generateCode: () => string;

  constructor(private readonly opts: EmployerEmailVerifierOptions) {
    const ttlMs = opts.ttlMs ?? EMPLOYER_OTP_TTL_MS;
    const maxAttempts = opts.maxAttempts ?? EMPLOYER_OTP_MAX_ATTEMPTS;
    const hourlyLimit = opts.hourlyLimit ?? EMPLOYER_OTP_HOURLY_LIMIT;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError("ttlMs must be a positive finite number");
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) throw new RangeError("maxAttempts must be a positive integer");
    if (!Number.isSafeInteger(hourlyLimit) || hourlyLimit <= 0) throw new RangeError("hourlyLimit must be a positive integer");
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.hourlyLimit = hourlyLimit;
    this.generateCode = opts.generateCode ?? (() => String(randomInt(0, 1_000_000)).padStart(6, "0"));
  }

  private emailHash(app: AppId, email: string): string {
    return keyedHash(this.opts.hashKey, `employer-email:${app}:${email}`);
  }

  private codeHash(app: AppId, memberId: MemberId, email: string, code: string): string {
    return keyedHash(this.opts.hashKey, `employer-otp:${app}:${memberId}:${email}:${code}`);
  }

  async start(
    tx: SQL,
    input: { app: AppId; memberId: MemberId; company: string; email: string; companyDomain?: string },
  ): Promise<EmployerVerifyStartResult> {
    if (!isCareerDomain(input.app)) return { ok: false, error: "invalid_company" };
    const company = input.company.trim();
    if (!company || company.length > 80) return { ok: false, error: "invalid_company" };
    const parsed = parseWorkEmail(input.email);
    if (!parsed) return { ok: false, error: "invalid_email" };
    const domainCheck = companyMatchesWorkEmailDomain(company, parsed.domain, input.companyDomain);
    if (!domainCheck.ok) return { ok: false, error: domainCheck.reason };
    if (!this.opts.transport) return { ok: false, error: "email_transport_unavailable" };

    const now = this.opts.now();
    const hourAgo = new Date(now - HOUR);
    const [recent] = await tx<{ n: number }[]>`
      select count(*)::int as n from network.employer_email_verifications
      where app_id = ${input.app} and member_id = ${input.memberId} and created_at >= ${hourAgo}`;
    if (Number(recent?.n ?? 0) >= this.hourlyLimit) {
      return { ok: false, error: "rate_limited" };
    }

    const code = this.generateCode();
    if (!SIX_DIGITS_RE.test(code)) throw new Error("employer verification code must be 6 digits");
    const challengeId = randomUUID();
    const expiresAt = now + this.ttlMs;
    const emailDigest = this.emailHash(input.app, parsed.email);
    const codeDigest = this.codeHash(input.app, input.memberId, parsed.email, code);

    const safeCompany = sanitizeCompanyForEmail(company);
    const ttlMinutes = Math.max(1, Math.round(this.ttlMs / MINUTE));
    const sendResult = await this.opts.transport.send({
      oppId: `employer-verify:${challengeId}`,
      app: input.app,
      candidateId: input.memberId,
      managerId: input.memberId,
      candidateEmail: parsed.email,
      managerEmail: parsed.email,
      subject: `Employer verification code for ${safeCompany}`,
      text: `Your hiring manager verification code for ${safeCompany} is ${code}. Enter this code within ${ttlMinutes} minutes to verify your employer account. If you did not request this code, you can ignore this message.`,
      at: now,
    });
    if (!sendResult.ok) {
      return { ok: false, error: "email_send_failed" };
    }

    // Supersede any earlier open challenges for the same member + work email.
    await tx`
      update network.employer_email_verifications
      set consumed_at = ${new Date(now)}
      where app_id = ${input.app} and member_id = ${input.memberId}
        and email_hash = ${emailDigest} and consumed_at is null`;

    await tx`
      insert into network.employer_email_verifications
        (app_id, id, member_id, company, company_domain, email_hash, email_domain, code_hash, attempts, created_at, expires_at)
      values (
        ${input.app}, ${challengeId}::uuid, ${input.memberId}, ${company}, ${domainCheck.matchedDomain},
        ${emailDigest}, ${parsed.domain}, ${codeDigest}, 0, ${new Date(now)}, ${new Date(expiresAt)}
      )`;

    return {
      ok: true,
      challengeId,
      company,
      domain: parsed.domain,
      expiresAt,
    };
  }

  async confirm(
    tx: SQL,
    input: { app: AppId; memberId: MemberId; email: string; code: string },
  ): Promise<EmployerVerifyConfirmResult> {
    if (!isCareerDomain(input.app)) return { ok: false, error: "no_pending_challenge" };
    const parsed = parseWorkEmail(input.email);
    if (!parsed) return { ok: false, error: "invalid_email" };
    const code = input.code.trim();
    if (!SIX_DIGITS_RE.test(code)) return { ok: false, error: "invalid_code" };

    const now = this.opts.now();
    const emailDigest = this.emailHash(input.app, parsed.email);
    const [challenge] = await tx<ChallengeRow[]>`
      select id::text as id, company, company_domain, email_domain, code_hash, attempts, expires_at, consumed_at
      from network.employer_email_verifications
      where app_id = ${input.app} and member_id = ${input.memberId}
        and email_hash = ${emailDigest} and consumed_at is null
      order by created_at desc, id desc
      limit 1
      for update`;
    if (!challenge) return { ok: false, error: "no_pending_challenge" };
    if (challenge.expires_at.getTime() <= now) {
      await tx`
        update network.employer_email_verifications
        set consumed_at = ${new Date(now)}
        where app_id = ${input.app} and id = ${challenge.id}::uuid`;
      return { ok: false, error: "expired" };
    }
    if (challenge.attempts >= this.maxAttempts) {
      return { ok: false, error: "too_many_attempts" };
    }

    const expected = this.codeHash(input.app, input.memberId, parsed.email, code);
    if (!safeEqual(expected, challenge.code_hash)) {
      const nextAttempts = challenge.attempts + 1;
      await tx`
        update network.employer_email_verifications
        set attempts = ${nextAttempts},
            consumed_at = ${nextAttempts >= this.maxAttempts ? new Date(now) : null}
        where app_id = ${input.app} and id = ${challenge.id}::uuid`;
      return { ok: false, error: nextAttempts >= this.maxAttempts ? "too_many_attempts" : "invalid_code" };
    }

    const [consumed] = await tx<{ id: string }[]>`
      update network.employer_email_verifications
      set consumed_at = ${new Date(now)}, verified_at = ${new Date(now)}
      where app_id = ${input.app} and id = ${challenge.id}::uuid and consumed_at is null
      returning id::text as id`;
    if (!consumed) return { ok: false, error: "no_pending_challenge" };

    // Close any concurrent sibling open challenges for the same member + email so older OTPs cannot replay.
    await tx`
      update network.employer_email_verifications
      set consumed_at = ${new Date(now)}
      where app_id = ${input.app} and member_id = ${input.memberId}
        and email_hash = ${emailDigest} and consumed_at is null and id <> ${challenge.id}::uuid`;

    await verifyEmployer(tx, input.app, input.memberId, challenge.company, now, {
      source: "work_email_otp",
      domain: challenge.email_domain,
    });

    return {
      ok: true,
      company: challenge.company,
      domain: challenge.email_domain,
      verifiedAt: now,
    };
  }
}
