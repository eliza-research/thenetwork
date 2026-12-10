# All 65 External Services: Official API Docs, npm SDK, MCP Server & Mock/Caller Parity Audit

- **Date:** 2026-12-06
- **Branch:** `develop` (`/Users/nubs/thenetwork-eliza-meetup`)
- **Baseline:** `190056b38`
- **Provenance:** Hand-written audit synthesis and remediation record backed by current official external API documentation, npm SDK & MCP server reviews across all 65 services in `emulators/manifest.json`, live redacted captures (`23/65` verified), and full automated verification (unit, integration, dual-twin contract, security, deploy `workerd`, E2E, and simulation gates).

## 1. Scope & Summary

All **65/65** external services in `emulators/manifest.json`, both local twin implementations (`packages/mock-services/` and `test/twins/`), and all production callers across `packages/` and `apps/` were audited against current official API specifications, npm SDKs, and MCP servers across six parallel domain reviews:

| Domain | Services | P0 (Prod Breaks Fixed) | P1 (Mock / Twin Drift Fixed) |
|---|---:|---:|---:|
| Comms, Telephony, Email, Work-Comms & Devices | 10 | 15 | 46 |
| AI/LLM, Cloudflare Infra, Storage & Maps/Venues | 10 | 7 | 24 |
| Events & Social Platforms | 12 | 21 | 16 |
| Jobs, Gigs, Recruiting, Dating & Exchange | 12 | 24 | 17 |
| Payments, Payouts, Video/Voice AI, Print, Links & Apollo | 12 | 22 | 43 |
| Paid Ads & Public Research/Discovery Feeds | 9 | 15 | 17 |
| **Total** | **65** | **104** | **163** |

## 2. Production Code Fixes Applied

- **Core, Platform, Network & Observatory (`packages/{core,platform,network}/`, `apps/observatory/`):**
  - `public-events` (Socrata): fixed NYC `openDataSocrata` to verified `w3wp-dpdi.json`, removed invalid/restaurant-inspection dataset IDs from other cities, parsed naive local timestamps via city IANA timezone, and wired `SOCRATA_APP_TOKEN`.
  - `luma`, `eventbrite`, `meetup`: switched Luma list to `/v1/calendars/events/list`, implemented 2-step `/v1/events/cancel/request` -> `/v1/events/cancel`, unwrapped `{ guest }` in `readLumaGuest`, fixed date-only JSON-LD `startDate` false `isAfterDark`, and passed `lat`/`lon` on Meetup `keywordSearch`.
  - `google-places`, `yelp`, `turnstile`, `openstreetmap`: fixed Google Places New 24/7 single-period hours parsing, handled missing `hours` on Yelp search with capped JSON reads, enabled public HTTPS `YELP_MCP_URL` + MCP `initialize`/`Mcp-Session-Id`/`Accept: text/event-stream`/`yelp_agent`, verified Turnstile `res.ok` + `expectedAction`, changed Observatory `referrer` to `strict-origin-when-cross-origin` (OSMF policy) + `<meta name="observatory-tile-url">` + loopback dev tile CSP.
  - `work-comms`: added Resend/Daily `User-Agent`, clamped Daily room names to `<= 41` chars, minted Daily `/v1/meeting-tokens` for private rooms, extracted recipient from `data.to[0]` before `data.from` on bounce/complaint webhooks, parsed nested `data.bounce.*`, and classified `email.delivery_delayed` / `Transient` bounces as `soft_bounce`.
  - `greenhouse`, `lever`, `ashby`, `indeed`, `rentahuman`, `upwork`, `adzuna`, `ycombinator`, `github`, `hn-algolia`: raised ATS cap (`512 KB -> 8 MB`), decoded HTML entities before stripping tags in `cleanExternalSnippet`, passed Greenhouse `?content=true`, read Lever/Ashby workplace & compensation fields, added full Streamable HTTP MCP handshake + `location`/`query`/`structuredContent` to Indeed MCP, fixed `RENTAHUMAN_API_KEY`/`X-API-Key`/`/api/bounties`, added Upwork `POST /graphql`, preferred Adzuna `redirect_url`, fixed YC annual salary `priceCents` outlier, dropped invalid GitHub `is:hireable` and hydrated `/users/{login}` to enforce `hireable === false`, and added 2-step `story_${id}` lookup for HN Algolia comments.
- **Marketing Engine (`apps/marketing/`):**
  - Webhooks & antifraud (`server.ts`, `inbound-classifier.ts`, `antifraud.ts`, `bd-engine.ts`): parsed Blooio `data.contact.identifier` & `data.external_id`; rejected Twilio Lookup `sms_pumping_risk.number_blocked === true`; parsed nested Resend `data.bounce.*` and classified `email.delivery_delayed` as `soft_bounce`; normalized raw Base64 SendGrid SPKI keys; added Postmark Basic Auth / static webhook token verification; verified Luma `Webhook-Signature: t=...,v1=...`; reconciled Tremendous `REWARDS.DELIVERY.FAILED`/`SUCCEEDED` via `GET /api/v2/rewards/{id}`; stored real Dub link `id` + `ext_` external-ID patch prefix.
  - Paid, Ads, Social, Discovery, Video & Devices (`adapters/{paid,ads,social,apollo,gmail-draft}.ts`, `fiat-payout.ts`, `discovery.ts`, `video-factory.ts`, `devices/bridge.ts`): Resend `User-Agent`, required `AGENTMAIL_INBOX_ID`, SendGrid `X-Message-ID` header capture, Postmark `Accept` + `ErrorCode !== 0`, Stripe `metadata[campaignId]`/`metadata[taskId]`, Tremendous `testflight.tremendous.com` sandbox + `reward.products`/`campaign_id`, Google Ads `v23` + valid Campaign fields + `conversionDateTime` format + `GOOGLE_ADS_CUSTOMER_ID`/`login-customer-id`, Meta Ads `v22.0` + `/{META_PIXEL_ID}/events` + `special_ad_categories` + `action_source` + `fbc` format, HeyGen `character`, Runway `gen4_turbo` + `promptImage`, Kling HS256 JWT (`Clock`), Hedra model UUID/`start_keyframe_id`, ElevenLabs voice ID + `AdapterExecuteContext` alignment, Printful `X-PF-Store-Id` + `?confirm=1`, 4over HMAC + `jobs[]`, Dub `tagNames`/`tagIds`, Apollo `last_name_obfuscated` + JSON-body `run_waterfall_email: false`, LinkedIn `LinkedIn-Version`/`X-Restli-Protocol-Version`/`x-restli-id`, Reddit form-urlencoded + `api_type=json` + `oauth.reddit.com`, YouTube `/upload/youtube/v3/videos`, X user token + username resolution, Instagram `v22.0` + container `FINISHED` poll, TikTok `error.code !== "ok"` + DM guard, Discord `DiscordBot` `User-Agent`, GitHub token/headers/hydration, HN `search_by_date`, OpenAlex `api_key`, SEC email-bearing `User-Agent`, Gmail `pathSlot` regex, WDA W3C `/session/:id/actions` + `value.sessionId`.

## 3. Mock-Services, Dual-Twin Parity & Manifest Alignment

- Reconciled all 31 service handlers in `packages/mock-services/src/services/`, `packages/mock-services/src/{index,state,webhooks,twin-env,twin-fetch}.ts`, and all 16 files in `test/twins/` so both twin stacks enforce the real API contracts fixed above (including per-service tagging in `index.ts`/`ops.ts`, real RSA-2048 X.509 PEM certs in `cf-access.ts`, R2 SigV4 `x-twin-original-url`/`us-east-1`/multipart ETag/`delimiter`, Workers AI live capture shape, Yelp search without `hours`, Slack `text/plain` `"ok"`, WDA W3C actions, Tremendous `REWARDS.DELIVERY.*`, Dub tag objects, GitHub summary-only `/search/users` + 404 unknown `/users/:login`, and missing `twin-fetch` host rewrites).
- Updated `emulators/manifest.json` metadata (`docsUrl`, `files`, `envVars`, `baseUrlEnvs`, aliases, parameterized `:accountId`) and refreshed `contractHash` across all 65 entries without fabricating any `"verified"` status (`23 verified, 42 unverified, 0 stale, 0 uncovered`).

## 4. Notable Official npm SDKs & MCP Servers Identified (P2 Reference)

All 65 services currently use dependency-free `fetch` adapters (zero vendor bloat, deterministic `Clock`/twin interception). Notable official SDKs/MCPs evaluated during audit for future optional adoption:
- `@modelcontextprotocol/sdk` (`StreamableHTTPClientTransport` for Indeed MCP, Yelp MCP, RentAHuman MCP), `@blooio/sdk` / `blooio/blooio-mcp`, `twilio` / `@twilio-alpha/mcp`, `resend` / `mcp.resend.com`, `agentmail` / `mcp.agentmail.to`, `stripe` / `@stripe/agent-toolkit`, `@elevenlabs/elevenlabs-js` / `api.elevenlabs.io/v1/mcp`, `@runwayml/sdk` / `dev.runwayml.com/mcp`, `dub`, `openai`, `@aws-sdk/client-s3`, `@octokit/rest` / `github/github-mcp-server`, `google-ads-api` / `googleads/google-ads-mcp`, `facebook-nodejs-business-sdk`, `mcp.openalex.org`.

## 5. Verification Receipts

| Check | Result |
|---|---|
| `pnpm exec vitest run packages/mock-services/test/ test/twins/contract.test.ts` | **PASS: 11/11 files, 107/107 tests** |
| `OBSERVATORY_PG_PORT=54339 pnpm exec vitest run tests/e2e/{full-app-world-sim,full-app-sim,living-external-world,full-local-emulation}.e2e.test.ts` | **PASS: 4/4 files, 16/16 tests (9.6s)** |
| `OBSERVATORY_PG_PORT=54339 pnpm exec vitest run apps/marketing/test/ packages/platform/test/{external-recs,venue-provider}.test.ts packages/network/test/{work-comms,coordination-upgrades.integration}.test.ts` | **PASS: 36/36 files, 474 passed \| 1 skipped** |
| `REQUIRE_PG=1 OBSERVATORY_PG_PORT=54339 pnpm run security` | **PASS: 12/12 files** |
| `REQUIRE_PG=1 OBSERVATORY_PG_PORT=54339 pnpm run sim --only evals --only relay --only exchange --only fallback --only meetup --only five-city --only safety --only ops --only marketing --only journeys --only full-app` | **PASS: 313/313 blocking gates (16.8s; `full-app` 35/35 in 4.0s)** |
| `pnpm run test:deploy` (Cloudflare `workerd`) | **PASS: 11/11 tests** |
| `pnpm run typecheck` (all 9 targets) | **PASS: 9/9 (2.5s)** |
| `NODE_OPTIONS=--max-old-space-size=8192 pnpm run lint:ui` | **PASS: 0 errors, 0 warnings** |
| `pnpm run eliza:pin`, `pnpm run check:mirror`, `pnpm run spec:check-generated` (290/290), `pnpm run check --only review --frozen` (`next: all green`), `plugins/build.ts --check`, `cmp -s AGENTS.md CLAUDE.md` | **PASS** |
| `pnpm run spec:emulate audit && pnpm run spec:emulate status` | **PASS: 65 entries (23 verified, 42 unverified, 0 stale, 0 uncovered)** |
| Code invariant diff check (`Date.now()`, `new Date()`, `Math.random()` in production packages) | **PASS: 0 violations** |
