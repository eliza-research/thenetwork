# Marketing Engine Audit, Local-Device Gmail Rail & Completion Design

Date: 2026-11-30
Status: Approved for implementation

## 1. Local-Device Gmail Primary Rail (`https://browser-use.com/skills/gmail`)

Resend is retired as the primary email rail in `apps/marketing`. Email drafting, sending, and reply/bounce/STOP reconciliation run directly from the operator's local Chrome session using the Browser Use Gmail domain skill (`gmail_local`), with zero third-party email billing required:

- **Modes:** `draft` (safe default: opens compose, fills recipient/subject/body/attachments, leaves open for human inspection) and `send` (explicit opt-in: runs all 9 compliance checks, clicks Send, verifies `"Message sent"` confirmation, captures thread ID).
- **Compliance & Safety:** `lintComplianceCopy({ transport: "gmail_local" })` enforces plain-text CAN-SPAM postal address, signed `/api/unsubscribe?token=...` link, `"Reply STOP to opt out"`, and transparent AI/brand disclosure (replacing SMTP-only RFC 8058 headers unavailable in Gmail Web UI). Every draft and send enforces `LeakGuard`, `contact_fence`, `SuppressionSync`, `LIVE_TEST_ALLOWLIST_EMAILS`, 64-bit `SimHash` entropy, GCRA rate limiting, and Gmail daily warmup caps (`5 -> 15 -> 30 -> 50/day`). Login, 2FA, or CAPTCHA challenges immediately fail closed with `needs_takeover` (never bypassing CAPTCHA).
- **Webhook-Free Reply, Bounce & STOP Loop:** `poll` searches `#search/in:inbox newer_than:7d` and `#search/(from:mailer-daemon OR from:postmaster) newer_than:7d`, reconciling only tracked marketing recipients to update `outreach_messages`, `vip_prospects`, `bd_deals`, `contact_suppression`, and circuit breakers.
- **Automated Testing:** A loopback Mock Gmail web page + Playwright-CDP harness exercises real browser compose, send, confirmation, reply/bounce/STOP polling, and `needs_takeover` in CI without Google credentials.

## 2. Two Alternative Implementations Considered (Design Defense)

1. **Google Gmail REST API (OAuth 2.0 + Google Cloud Verification):** Rejected because restricted `gmail.send` / `gmail.modify` OAuth scopes require expensive CASA Tier-2 security assessments, Google Cloud app verification, and central token storage.
2. **Transactional ESP (Resend / Postmark / AWS SES):** Rejected as primary per founder direction ("sending from the local device and not use resend") due to external account/domain warmup dependencies, webhook infra requirements, and paid billing gates for local testing.

## 3. Summary of Engine, Store, API & UI Remediations

- **Domain Workflows:** Fix Discovery (`{{limit}}`, `githubLocationQuery`, mock routes, lead conversion to BD/VIP), close Attribution → Bandit observation loop + Day-15 reallocation, make `AgentLifecycleManager.runAutopilotTick` execute safe `appId`-isolated structured actions, wire BD/VIP/Video/Crowdsourcing/Anti-Fraud/Intake/Playbooks end-to-end, and replace bare `/\b1[3-7]\b/` regex with age-context matching.
- **Store/DB/API:** Fix `"discord"` check constraints, `recordOperatorAudit` `NOT NULL`, `supply_demand_k5` null-age filtering, `upsertBanditArm`/`upsertChannelAccount` conflict overwrites, `authorizeSpend` replay validation, `isPhoneHashSuppressed` & `checkContactFence` gaps, 2× analytics double-counting, webhook/unsubscribe/proof/campaign-audit security holes, persistent `marketing.runtime_state`, and missing CRUD/export/daemon/Gmail endpoints.
- **React Command Center (`apps/marketing/web/`):** Fix all broken API bindings (City Readiness, structured 400/403 errors, VIP send, Adapter Readiness, 7×24 Heatmap day alignment, TimeSeriesChart, `airGapClass`, grouped SliceExplorer, SSE reconnect + polling) and wire full operator CRUD + Local Gmail controls across all 5 workspaces.
