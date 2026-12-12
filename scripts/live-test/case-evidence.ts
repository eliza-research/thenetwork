import type { ProbeResult } from "./probes.ts";
import type { CaseDefinition, ProbeKey } from "./types.ts";

export type NamedCheck = readonly [file: string, title: string];

export const caseTests: Readonly<Record<string, readonly NamedCheck[]>> = {
  "LT-CORE-03": [
    ["packages/network/test/review-judge.integration.test.ts", "a ledger at the daily review budget makes no call, defers without deciding, and recovers at UTC midnight"],
    ["packages/network/test/review-judge.integration.test.ts", "a request counter at NETWORK_REVIEW_JUDGE_MAX_REQUESTS makes no call and holds the item as request limit reached"],
    ["packages/network/test/pass2-safety-and-perf.test.ts", "LLMBudget UTC day-rollover refreshes spend and seeds request count from cost_ledger before tick"],
  ],
  "LT-CORE-11": [
    ["tests/e2e/connector-signup.e2e.test.ts", "an under-13 age at Finish signup declines the join and deletes the draft"],
    ["tests/e2e/connector-signup.e2e.test.ts", "a signed under-13 answer erases drafts and the floor refuses both signed and verified older retries"],
    ["packages/network/test/service-apps.test.ts", "text joins: an open app asks for name and age and stores nothing until the age check passes; invite-only answers once; keywords on the shared line pick the app"],
    ["packages/network/test/shared-agent.integration.test.ts", "a signed quoted youth cue does not restrict the adult sender"],
  ],
  "LT-CORE-13": [
    ["tests/e2e/five-cities.e2e.test.ts", "all 20 <app>:<city> networks are seeded and mounted in NetworkService"],
    ["tests/e2e/five-cities.e2e.test.ts", "HTTP joins route all four apps to five cities with isolated reads and NYC-only matching"],
    ["packages/platform/test/db.test.ts", "row-level security: each app's console role reads its own rows only; the service role writes only its app"],
    ["packages/network/test/five-cities-venues-work-intro.test.ts", "whenPhrase and localDateParts honor the member city timezone"],
    ["packages/network/test/five-cities-venues-work-intro.test.ts", "travel time includes the Bay Bridge, 405 and East River penalties in both directions"],
  ],
  "LT-CORE-15": [
    ["packages/network/test/venue-swap-notice-claim.integration.test.ts", "a private venue objection sends only a neutral peer notice"],
    ["packages/network/test/venue-swap-notice-claim.integration.test.ts", "a private venue objection accepts a direct request to move"],
    ["packages/network/test/venue-swap-notice-claim.integration.test.ts", "a queued venue-swap notice rechecks the seat and the venue (peer dropped)"],
    ["packages/network/test/venue-swap-notice-claim.integration.test.ts", "a queued venue-swap notice rechecks the seat and the venue (venue swapped again)"],
  ],
  "LT-CORE-23": [
    ["packages/network/test/pass3-journeys-coordination.test.ts", "unanchored emergency and panic texts trigger statesImmediateDanger while benign texts do not"],
    ["packages/network/test/service-safety.test.ts", "a shared signed safety clarification returns to its exact pending report"],
    ["packages/network/test/service-safety.test.ts", "staff retry completes a durable ban after a process restart without recording another ban"],
  ],
  "LT-CORE-30": [
    ["packages/platform/test/db.test.ts", "apply twice cleanly on a fresh database; the second run applies nothing"],
    ["packages/platform/test/db.test.ts", "row-level security: each app's console role reads its own rows only; the service role writes only its app"],
    ["packages/platform/test/db.test.ts", "0129 catalog: zero RLS-enabled tables lack FORCE ROW LEVEL SECURITY and marketing tables enforce RLS"],
  ],
  "LT-CORE-34": [
    ["tests/e2e/notify.e2e.test.ts", "a delivered send is read once by the person's assistant, in its own app only"],
    ["tests/e2e/notify.e2e.test.ts", "assistant links require the digest's one app and a grant that can read it"],
    ["tests/e2e/notify.e2e.test.ts", "a text from the member counts as using the thread; the inbox's own send goes through consent-checked delivery"],
    ["tests/e2e/notify.e2e.test.ts", "signed shared texts page the member's current inbox and stop stale private replies from replaying"],
    ["tests/e2e/notify.e2e.test.ts", "a queued assistant handoff is suppressed when its exact app grant ends"],
  ],
  "LT-MCP-02": [
    ["packages/mcp/test/oauth.test.ts", "a wrong code_verifier is refused, and a second use of the code revokes what the first issued"],
    ["packages/mcp/test/oauth.test.ts", "PKCE is required and only S256; a bad request is an error page on this site, never a redirect"],
    ["packages/mcp/test/oauth.test.ts", "access tokens expire; refresh rotates; a reused refresh token ends the grant"],
    ["packages/mcp/test/pg.test.ts", "full flow, refresh rotation and replay, with hashes only at rest"],
  ],
  "LT-MCP-08": [
    ["packages/mcp/test/oauth.test.ts", "a membership-only grant cannot read or write profile, standing intent or photo tools"],
    ["packages/mcp/test/mcp-pass4-decide.test.ts", "get_context obeys lawContextProfileNeedsProfileRead: omits profile/looking_for without profile:read and includes both with profile:read"],
    ["packages/mcp/test/oauth.test.ts", "expanded scopes require an explicit decision and cannot mutate the older grant"],
  ],
  "LT-MCP-09": [
    ["packages/mcp/test/mcp.test.ts", "a stopped or held member gets nothing delivered, and a grant can send at most 5 profiles a day"],
    ["packages/mcp/test/mcp-pass4-decide.test.ts", "set_availability and set_red_lines validate inputs, refuse non-live members, delegate to hooks, and enforce daily profileDailyCap (5/day)"],
    ["tests/e2e/connector-updates.e2e.test.ts", "only three assistant changes to a standing request commit in one day"],
  ],
  "LT-MCP-10": [
    ["packages/mcp/test/mcp.test.ts", "refuses disguised phones, codes and emails on submit_profile and withholds disguised codes on read_profile"],
    ["packages/mcp/test/updates.test.ts", "withholds disguised phone and email summaries while passing benign updates and links"],
    ["tests/e2e/connector-updates.e2e.test.ts", "an update that fails the output leak gate is withheld and stays unseen"],
  ],
  "LT-MCP-11": [
    ["tests/e2e/connector-signup.e2e.test.ts", "an app-bound Finish signup link prefills once and keeps the same MCP grant"],
    ["packages/mcp/test/mcp-pass4-decide.test.ts", "finish_signup_url without browser session runs PhoneView -> CodeView OTP, rejects wrong phone, and completes signup for matching phone"],
  ],
  "LT-MCP-14": [
    ["packages/mcp/test/oauth.test.ts", "SD-394: owner change during bearer or tool execution revokes grant and writes consent_revoked audit"],
    ["packages/mcp/test/pg.test.ts", "a person ban ends issued access and refresh tokens and unused authorization codes; another person keeps access"],
    ["tests/e2e/connector-signup.e2e.test.ts", "LT-MCP-14 app leave keeps other grants and a draft until the verified owner erases the account"],
  ],
  "LT-SITE-14": [
    ["sites/test/sites.test.ts", "each plugin skill and its MCP dependency use its own app's ntwrk.party endpoint, and the snapshots are current"],
    ["sites/test/sites.test.ts", "the plugin manifests say what the connector does"],
    ["sites/test/signup-model.test.ts", "every plugin snapshot replays every path of the agentSignup model"],
  ],
  "LT-OBS-02": [
    ["apps/observatory/test/staff.test.ts", "per-command and per-route role checks on the server"],
    ["apps/observatory/test/staff.test.ts", "matching switch and config history: admin only, with the staff id"],
    ["packages/platform/test/db.test.ts", "row-level security: each app's console role reads its own rows only; the service role writes only its app"],
    ["apps/observatory/test/staff.test.ts", "an analyst's members carry no age band: no age, minor flag, under-13 decline, weekly or calendar opt-in or community"],
    ["apps/observatory/test/staff.test.ts", "PII reveal: safety or admin, with a reason, for 5, 10 or 15 minutes only; audited before data; staff access shown on the member"],
    ["apps/observatory/test/staff.test.ts", "Cloudflare Access: the JWT is verified (signature, audience, issuer, expiry, issue time) before the email is trusted"],
  ],
  "LT-OBS-03": [
    ["apps/observatory/test/staff.test.ts", "OBS-05: a WS ticket issued before expiry does not open a socket after the sign-in expires"],
    ["apps/observatory/test/staff.test.ts", "OBS-05: a WS ticket issued before a role is taken away does not open a socket after it"],
    ["apps/observatory/test/staff.test.ts", "applies refreshed staff grants to the next Observatory socket update"],
    ["apps/observatory/test/staff.test.ts", "OBS-05: an SSO socket closes when its role is taken away in platform.staff_roles (4403)"],
  ],
  "LT-OBS-05": [
    ["apps/observatory/test/staff-steps.integration.test.ts", "LT-OBS-05 scoped safety stops both teen networks and only an audited admin restores them"],
  ],
  "LT-OBS-08": [
    ["apps/observatory/test/staff.test.ts", "PII reveal: safety or admin, with a reason, for 5, 10 or 15 minutes only; audited before data; staff access shown on the member"],
    ["apps/observatory/test/staff.test.ts", "audit: repeated redacted reads within 60 s share a row and each revealed read writes a new row"],
    ["apps/observatory/test/staff.test.ts", "real revealed reads stop during a PostgreSQL audit outage and expire at the grant deadline"],
  ],
  "LT-DEPLOY-01": [
    ["packages/platform/test/proxy.test.ts", "the signed host picks the app; a client's own X-Forwarded-Host or proxy headers change nothing"],
    ["deploy/backend/backend.test.ts", "unsigned or wrongly signed: every proxy and forwarding header is removed"],
    ["deploy/router.test.ts", "strips spoofed proxy and IP headers and signs v1, method, path with query, host, ip, ts (the one platform contract)"],
    ["deploy/router.test.ts", "the backend's verifier (packages/platform proxy.ts) accepts what the router sends, and refuses a forgery"],
  ],
  "LT-DEPLOY-06": [
    ["packages/platform/test/db.test.ts", "row-level security: each app's console role reads its own rows only; the service role writes only its app"],
    ["packages/platform/test/db.test.ts", "PLAT-22 platform_service may not change apps, networks, lines, settings or staff roles, nor edit a consent event"],
    ["deploy/backend/backend.test.ts", "a deployed environment needs every secret"],
    ["deploy/backend/backend.test.ts", "every refused boot fact stops loadConfig with its own message, in staging and production"],
  ],
  "LT-DEPLOY-09": [
    ["deploy/backend/backend.test.ts", "phone numbers are masked and text and secrets are dropped"],
    ["deploy/backend/backend.test.ts", "nested fields are recursively redacted and circular objects or BigInt never crash logging"],
    ["deploy/backend/backend.test.ts", "an error in the service is a 500 without detail, and the access log has no phone or query"],
    ["deploy/backend/backend.test.ts", "an unexpected error on the staff port returns 500 with build header and redacted error log"],
  ],
  "LT-EXT-04": [
    ["packages/core/test/pass3-llm-and-scripts.test.ts", "externalEvents 18+ parser, Partiful lookbehinds, parameterized screening questions, and STOP footer"],
    ["packages/network/test/growth-oon-bridge.integration.test.ts", "contactHash conversion, firewalled peon_external_referrals, zero-PII sourcing demand, once-only post-event invites, and marketing.supply_deficit_k5"],
  ],
  "LT-EXT-11": [
    ["packages/platform/test/meetup-venues-external.pg.test.ts", "writeAgeReading and saveSignupBirth purge bound external prospects on underage disclosures"],
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "PgMeetupStore prospect lifecycle + svc.purge() TTL expiry + global suppression bridge with PgMarketingStore + kill-switch preserving off-app SMS + RelayDesk panic halt"],
    ["packages/core/test/pass3-llm-and-scripts.test.ts", "externalMatchmaker tone, grammar, single-polarity opt-out, transparent disclosure, CTIA STOP, and reply parser"],
  ],
  "LT-EXT-13": [
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "LT-EXT-13 staff suspension closes only pre-SMS sourcing and preserves off-app tickets"],
  ],
  "LT-EXT-14": [
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "real HTTP staff routes (venues, external-events, matchmakers peon 403, ops/cities), signed POST /webhooks/luma & T-24h quorum sweep"],
    ["packages/platform/test/meetup-venues-external.pg.test.ts", "strict fail-closed slop-only RLS on external_prospects, external_sourcing_tickets, and external_prospect_suppressions"],
    ["packages/platform/test/db.test.ts", "0117-0119 RLS, cross-app tag isolation, observatory denials, and exchange CHECK constraints"],
  ],
  "LT-EXT-15": [
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "PgMeetupStore prospect lifecycle + svc.purge() TTL expiry + global suppression bridge with PgMarketingStore + kill-switch preserving off-app SMS + RelayDesk panic halt"],
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "sourcing ticket updates cannot create or replay a warm invite around the quality gate"],
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "P0/P1 real-PG regressions: minor anchor rejected at publish, valid warm_invite transition, non-Luma T-24h eligibility recheck, venue hold release on cancel/reschedule, and work_intros persistence + forget erasure"],
  ],
  "LT-EXT-20": [
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "P0/P1 real-PG regressions: minor anchor rejected at publish, valid warm_invite transition, non-Luma T-24h eligibility recheck, venue hold release on cancel/reschedule, and work_intros persistence + forget erasure"],
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "seedCity idempotent x2 -> PgMeetupStore -> NetworkService hydrated red-line reveal, fail-closed empty pool, restart persistence & 3-pivot Top-1 flow"],
    ["packages/platform/test/meetup-venues-external.pg.test.ts", "platform.venue_concurrent_holds replaces dropped network.venue_concurrent_holds with cross-app visibility and denies network_observatory*"],
  ],
  "LT-EXT-24": [
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "seedCity idempotent x2 -> PgMeetupStore -> NetworkService hydrated red-line reveal, fail-closed empty pool, restart persistence & 3-pivot Top-1 flow"],
    ["packages/network/test/meetup-external-matchmaking.integration.test.ts", "real HTTP staff routes (venues, external-events, matchmakers peon 403, ops/cities), signed POST /webhooks/luma & T-24h quorum sweep"],
    ["packages/platform/test/meetup-venues-external.pg.test.ts", "0001..0101 migrates cleanly and idempotently; verifies city launch_status, 20 app-city networks, 10 personas (no throttled), and 75 bulk-seeded venues"],
  ],
  "LT-MKT-04": [
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-04 protects context and draft output through authenticated Marketing ticks"],
  ],
  "LT-MKT-07": [
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-07 linked contact decisions reach Marketing ticks, outreach, VIP, and Apollo"],
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-07 direct Gmail drafts respect a linked Platform STOP"],
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-07 phone intake rechecks Platform contact eligibility before promotion"],
  ],
  "LT-MKT-08": [
    ["apps/marketing/test/marketing.integration.test.ts", "phone STOP from Marketing reaches the Platform suppression fence"],
    ["apps/marketing/test/marketing.integration.test.ts", "a failed Platform STOP persists with local cancellation and recovers after server restart"],
    ["apps/marketing/test/marketing.integration.test.ts", "recycled-number release must outrank an older pending Marketing STOP"],
  ],
  "LT-MKT-09": [
    ["apps/marketing/test/prompts-and-copy.test.ts", "video factory enforces Triple-FTC, blocks slop.cash and 15-year-old cues, uses inclusive copy, localizes cities, and builds structured prompts"],
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-09 Apollo HTTP rejects minor disclosures and purges the contact cache"],
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-09 intake refuses a minor disclosure and preserves the suppression before promotion"],
    ["apps/marketing/test/marketing.integration.test.ts", "LT-MKT-09 applicant screening records minor decisions in Postgres before hiring"],
    ["apps/marketing/test/emulate-standalone-and-flows.integration.test.ts", "handles Twilio DTMF TwiML XML, SMS STOP bandit increment, and SMS underage suppression"],
    ["apps/marketing/test/emulate-standalone-and-flows.integration.test.ts", "ignores missing handle on social webhook and detects minor signal on social DM"],
  ],
};

export const sharedSuites: ReadonlySet<ProbeKey> = new Set([
  "security_suite_probe", "e2e_connector_probe", "journey_eval_offline", "journey_eval_live",
]);

export const needsCaseEvidence = (key: ProbeKey) =>
  sharedSuites.has(key) || key === "llm_live_roundtrip" || key === "marketing_live_probe";

export function hasOfflineJourneyEvidence({ exitCode, details }: Pick<ProbeResult, "exitCode" | "details">): boolean {
  const gates = details?.gates;
  return exitCode === 0 && details?.journeyExitCode === 0 && typeof details.traceCount === "number" && details.traceCount > 0
    && Array.isArray(gates) && gates.some(g => g?.blocking === true)
    && gates.every(g => g?.blocking === false || (g?.blocking === true && g.pass === true));
}

export function evaluateCase(def: CaseDefinition, raw: ProbeResult): ProbeResult {
  if (!needsCaseEvidence(def.probeKey)) return raw;
  const required = caseTests[def.id];
  if (raw.status !== "passed" && !(raw.status === "failed" && required && raw.assertions)) return raw;
  if (def.probeKey === "journey_eval_offline" && raw.status === "passed" && !hasOfflineJourneyEvidence(raw)) {
    return { ...raw, status: "failed", needsScriptReview: true, summary: "The offline journey evidence is incomplete or failed." };
  }
  let result = raw;
  if (required) {
    const verified = required.filter(([file, title]) => raw.assertions?.some(([path, name]) => path === file && title === name));
    if (raw.status === "failed" || verified.length !== required.length) return {
      ...raw, status: "failed",
      summary: raw.status === "failed" ? raw.summary : `${def.id} verified ${verified.length}/${required.length} required assertions.`,
      needsScriptReview: true, details: { ...raw.details, verified, missing: required.filter(test => !verified.includes(test)) },
    };
    result = { ...raw, summary: `${def.id} verified all ${verified.length} required assertions.`, details: { ...raw.details, verified } };
  } else if (sharedSuites.has(def.probeKey)) {
    const gates = raw.details?.gates;
    const requiredGates = def.probeKey.startsWith("journey_eval") && Array.isArray(gates)
      ? gates.filter(g => g.name === def.id && g.pass === true && g.blocking === true) : [];
    if (!requiredGates.length) return {
      ...raw, status: "manual_pending", summary: `${def.id} has no specific passing evidence in the shared suite.`,
      checklist: [`Verify ${def.title} independently. Record the case-specific evidence.`], needsScriptReview: true,
    };
  }
  return { ...result, details: { ...result.details, verifiedCase: def.id } };
}
