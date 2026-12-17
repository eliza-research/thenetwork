# Runbook: the real (non-simulated) side

This runbook covers the parts that will touch real member data: the `network` and `platform` Postgres schemas and their migrations, the read-only and audit roles, the local development database, the Network's stored state and tick lock, the production service, the Observatory's real-world mode, staff roles and the audit log, shadow engine runs, the review queue in production, and a deployment plan for later.

**Nothing is deployed.** No production database has the `network` schema yet. No real member data exists in this repository, and none may be committed.

Steps marked **[FOUNDER]** need the founder's approval before anyone does them. Steps marked **[CREDENTIALS]** need an account, a key or a password that only the founder or an admin holds. Do not do a marked step on your own.

Related: [runbook-simulation.md](runbook-simulation.md), [runbook-platform.md](runbook-platform.md) (the four apps in local dev), [observatory.md](observatory.md), [network.md](network.md), [admin-console.md](admin-console.md). PRD anchors: 31 (architecture and environments), 32.8 (review), 34.6 (shadow mode), 35 (admin console), 40 (the multi-app platform).

**Four apps, one backend.** Since 2026-10-08 the same database, service and console serve four apps: `ntwrk` (The Network), `love`, `career` and `friendship` (friends.help; migration 0007 renamed the old `buddies` rows, PRD 40.2). Anyone 13 or older may join any app; matching is 18+ everywhere, except friendship introductions on friends.help and in the ntwrk `Friend` lane between teen-ready people aged 13 to 18 born at most 2 calendar years apart, on from the start until staff stop them ([network.md](network.md) 6.3, owner decision 2026-11-22). The join asks for the birthday. A network id is `<app>:<city>` (`ntwrk:nyc`). Every app-scoped table has `app_id`. A person (one verified phone) can hold a membership in several apps; a member id belongs to one app.

Every command below was run on 2026-10-07 against the local development database, unless the step is marked. The migration runner, the per-app roles and the service with several networks were checked on 2026-10-08 on scratch databases.

## 1. The `network` and `platform` schemas

`pnpm run db:migrate` applies the two baselines, the numbered migrations in order, and then the service schemas. The table lists the initial migrations and the app ID change.

| Migration | File | What it holds |
|---|---|---|
| 0001 (baseline, repeatable) | `packages/db/schema.sql` | The `network` schema (below) |
| 0002 (baseline, repeatable) | `packages/network/db/network-state.sql` | What `PgStore` needs (below) |
| 0003 | `packages/db/migrations/0003_platform.sql` | The `platform` schema: settings, apps (the four rows), cities, networks (`<app>:<city>`, `matching_enabled`), people, phone identities (the only place a phone lives for platform members), memberships, consent events, share grants, person blocks, staff roles, audit (append-only), app lines, OTP challenges, sessions (hashed tokens), rate limits, suppression. The role `platform_service`. A trigger that refuses 555-01xx numbers in production. |
| 0004 | `packages/db/migrations/0004_network_apps.sql` | `app_id` on 13 network tables (backfilled to `ntwrk`), composite `(app_id, id)` keys, `members.person_id`, `home_city` as a foreign key to `platform.cities`, the state row `nyc` renamed to `ntwrk:nyc`, row-level security (forced) with the roles `network_observatory_<app>` and `network_service` |
| 0005 | `packages/db/migrations/0005_console_apps.sql` | `staff_audit.app_id`, one console view of the Network state per app (`network.network_state_console_<app>`), the role `network_observatory_cross_app` |
| 0006 | `packages/db/migrations/0006_platform_safety.sql` | `platform.age_floor` (the lowest age per keyed phone hash), `phone_identities.hold` (a number that may have a new owner), the SECURITY DEFINER functions `platform.person_cap_counts` and `platform.member_apps` (the two reads that span apps; the function owner must bypass row-level security, so run the migrations as a superuser or a BYPASSRLS role), and a backfill that gives The Network's members from before the platform a person, a phone and an ntwrk membership |
| 0134 | [`0134_concept_ids.sql`](../packages/db/migrations/0134_concept_ids.sql) | The app IDs are `love`, `friendship`, `career` and `ntwrk`. This migration updates the network IDs, memberships, matching data, scoped roles, views and row security policies in one transaction. |
| 0135 | [`0135_retire_marketing.sql`](../packages/db/migrations/0135_retire_marketing.sql) | Move pending opt-outs to Platform and keep previous video session owners and costs. |

**Upgrade to 0134 and 0135.** Stop the old backend, console and worker processes before the migration. Use the schema owner with `BYPASSRLS` and permission to manage the console roles. After commit, start the versions that use the new IDs. Check that each app login can read only its own rows. Public hostnames, member IDs, sealed grant data and signed consent proofs stay unchanged.

The two baseline files:

| File | What it holds |
|---|---|
| `packages/db/schema.sql` | The proposed canonical schema from PRD 32: members, channel identities, facets, intents, presence, edges, opportunities, participations, review items, messages, feedback, events, matching runs, requests, the Network state, the staff audit table, and the roles. Field names follow `packages/core/src/types.ts`. |
| `packages/network/db/network-state.sql` | What the Network's `PgStore` needs: `network.network_state`, `network.opportunities`, `network.participations`, `network.review_items` (with the new columns) and `network.requests`. It works before or after `schema.sql`. |

- Phones and emails live only in `network.channel_identities`.
- `network.review_items` holds one review record per opportunity (PRD 32.8; the judge or a staff approval, in the `approver` column): queued time, deadline, decision (`approve`, `reject`, `expired`), reason code, note, reviewer, and `origin`, `seconds_spent`, `edits`, `rerolls`, `invalidated`.
- `network.network_state` holds the whole Network state as one JSON document per network (section 6.2). The view `network.network_state_console` holds only the JSON paths the console reads.
- `network.requests` holds member requests: kind, category, want id, outcome, tries, opportunity. Never the member's words.
- `network.staff_audit` is append-only. Triggers refuse update, delete and truncate.
- Both files are idempotent. You can run them again on a database that has the schema.

### 1.1 Apply it

```bash
pnpm run db:migrate                                                   # the local dev database (starts the dev cluster)
pnpm run db:migrate -- --url postgres://$USER@localhost:54339/<db>    # another local database
```

The runner (`packages/db/migrate.ts`) keeps a ledger in `public.__migrations` with a checksum per migration. It runs every pending migration in one transaction, under the advisory lock `hashtext('thenetwork-migrate')`. A numbered migration runs once. A baseline (0001, 0002) runs again only when its text changes; both only create what is missing. The runner refuses a host that is not local.

Checked on 2026-10-08 on a scratch database: the first run printed `applied 0001_network_schema` to `applied 0005_console_apps`; the second run printed `"applied":[]`. `platform.networks` held `buddies:nyc`, `ntwrk:nyc`, `career:nyc` and `love:nyc`, with `matching_enabled` false for love and career. `platform.apps` held ntwrk `invite`, 13; the others `open`, 18. (History: since migration 0007 the ids are `friendship` and every join age is 13; migration 0011 lets an admin turn love and career matching on.)

The old way still works for the two baselines (code and tests that apply them directly):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/network/db/network-state.sql
```

A second run prints "already exists, skipping" notices and changes nothing. `PgStore.migrate()` applies `network-state.sql` only. `dev-pg.ts up` and `reset` run the migration runner (`reset` also drops the `network` and `platform` schemas and the ledger).

Checked on 2026-10-07 on a scratch local database: `network-state.sql` first, then `schema.sql`, then `network-state.sql` again. All three runs passed, and `review_items` had all 13 columns.

### 1.2 Change it (migrations)

**Caution:** `create table if not exists` does not change a table that exists. A new column, a changed check constraint or a dropped column in `schema.sql` does not reach an existing database.

Write every change as a new numbered file in `packages/db/migrations/` (`0006_<name>.sql`). Never change a numbered file after it ran anywhere: the runner records its checksum. Make each step safe to run again (`if not exists`, `do $$ ... $$` guards).

| Environment | How to change the schema |
|---|---|
| Local dev | Add the migration. Run `pnpm run db:migrate`. To start again, `node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts reset`, then seed again (section 3). |
| Tests | Each Postgres test creates its own database and runs the migrations (or the baseline files) on it, then drops it. Update `packages/platform/test/db.test.ts`, which lists the expected migrations (it fails today: it stops at 0004). |
| Staging, production | **[FOUNDER]** Run `migrate.ts` as a superuser or a `BYPASSRLS` role (forced row-level security applies to the table owner). The runner refuses non-local hosts today; a deploy needs a reviewed way to run it against Railway. |

### Retire the former marketing service before upgrading

If the ledger already contains `0134_retire_marketing`, leave that entry in place. The runner applies `0134_concept_ids` and then `0135_retire_marketing` by their full IDs. The second step checks for pending opt-outs again and updates the video session constraint and suppression function.

Fresh databases have no marketing schema. For an existing installation, stop outbound jobs and check whether the service sent real messages. If it did, keep the original GET and POST unsubscribe URLs and monitored STOP replies working until all issued links expire (the default was 30 days). Before shutting down the old service, confirm there are no active links or arrange separate suppression-only handling that records requests directly in Platform.

Pause the old writers and workers before migration. Record the number of pending opt-outs if `marketing.pending_platform_stops` exists. Migration 0135 moves these requests into `platform.suppression` in one transaction, preserving any existing suppression. Verify the pending count is zero afterward and leave the old writers stopped. No worker retries new writes to this queue. Keep the historical tables available for erasure and backup recovery. Existing corporate video sessions retain their original owners and costs. New sessions use a current app ID or `shared`.

## 2. The read-only role

`schema.sql` creates `network_observatory`, a role with no login:

- `usage` on schema `network` and `select` on every table in it, now and in the future;
- no access to `network.channel_identities` (phones and emails);
- no access to `network.network_state` (full names, what members told the Network, message texts). It reads the view `network.network_state_console` instead. The view names each JSON path it passes on: the matching switch, deferred sends (member, kind, message type and opportunity, never the text), trust levels, safety cases (ids, member, level, status, times, staff id, and per event its time, kind, points and reporter), counters and gate reasons (numbers only), and per member the age state (`minor`, `ageUnknown`) and the availability opt-ins (`calendar`, `weekly`, `offerMade`). A new field in the Network state does not reach the console until someone adds it to the view.

The Observatory also sets `default_transaction_read_only = on` for each session, and only issues `select`.

**Caution:** the role still reads member data (names in `network.members`, message bodies in `network.messages`). Treat any login in this role as access to member data.

**Roles per app (migrations 0004 and 0005).** Row-level security is on and forced on every app-scoped table.

| Role | Reads or writes |
|---|---|
| `network_observatory_<app>` (`_ntwrk`, `_love`, `_career`, `_friendship`) | Reads that app's rows only, and its own state view `network.network_state_console_<app>`. Give each app's console login this role (`OBSERVATORY_DATABASE_URL_<APP>`). |
| `network_observatory` | The original console role. Its row policies allow ntwrk only, but it can still read the shared view `network.network_state_console` for every app. Do not use it in production. |
| `network_observatory_cross_app` | The cross-app person view: memberships, blocks and the per-member facts the view shows, never a phone (`OBSERVATORY_PLATFORM_DATABASE_URL`). |
| `network_service` | The Network service: reads and writes only the app named in `set local app.app_id` for the unit of work. |
| `platform_service` | The public API: the `platform` schema. |

Superusers and `BYPASSRLS` roles skip row-level security. Never make a console login the table owner.

Until every writer sets `app.app_id`, a new row with no app gets the app in `platform.settings` `legacy_default_app` (`ntwrk`). Delete that row when every writer sets it; a write with no app then fails.

`schema.sql` also creates `network_observatory_audit`, a role with no login, for the audit log: `insert` and `select` on `network.staff_audit` only. Give it to the login in `OBSERVATORY_AUDIT_DATABASE_URL` (section 4.2) **[CREDENTIALS]**:

```sql
create role observatory_audit_writer login password '<from the secret store>' in role network_observatory_audit;
```

To give the Observatory a login **[CREDENTIALS]**:

```sql
create role observatory_reader login password '<from the secret store>' in role network_observatory;
```

Checked on a scratch local database: that login can read `network.members`, gets "permission denied" on `network.channel_identities`, and gets "permission denied" on any insert. The test `apps/observatory/test/real-console.test.ts` checks, as `network_observatory`, that `network.network_state` is refused and that the view holds only the paths above (no full name, no message text).

## 3. Local development Postgres

The local cluster runs on port **54339**. Do not use port 54329; another tool uses it.

```bash
node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts up      # first time: initdb; then start and run the migrations on the `network` database
node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts url     # prints postgres://$USER@localhost:54339/network
node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts reset   # drop and recreate the network and platform schemas
node --import tsx --env-file-if-exists=.env packages/db/dev-pg.ts down    # stop
```

- Data lives in `runs/pg` (`OBSERVATORY_PG_DIR` changes it; `OBSERVATORY_PG_PORT` changes the port).
- Code that only starts the cluster (`devPgUp()`, for example tests and `platform:dev`) no longer migrates the shared `network` database. Only `dev-pg.ts up`, `reset`, `seed.ts` and `pnpm run db:migrate` change it. For the platform, use a database of your own ([runbook-platform.md](runbook-platform.md)).
- It needs Postgres 16-18 (`brew install postgresql@16`). The pgvector extension is available in that install, but the schema does not use it yet.

Load data:

```bash
node --import tsx --env-file-if-exists=.env apps/observatory/db/seed.ts --from-dataset                 # the 500 synthetic members (public files only)
node --import tsx --env-file-if-exists=.env apps/observatory/db/seed.ts --from-sim --days 14 --seed 1  # a whole simulated run: messages, opportunities, review items, outcomes
pnpm run observatory:db                                                  # dev-pg up + seed --from-sim --days 14
```

**Caution:** `seed.ts` writes to the database. It refuses a host that is not local. Do not pass `--allow-remote` unless a human asks for it.

## 4. Real-world mode in the Observatory

```bash
NETWORK_DATABASE_URL=postgres://$USER@localhost:54339/network pnpm run observatory --mode real
```

The page shows "LOCAL DATABASE · read-only · PII scrubbed". There are no game controls. An admin can switch to game mode from the top bar, unless the server is real-only (4.3).

| Variable | Default | What it does |
|---|---|---|
| `NETWORK_DATABASE_URL` | falls back to `DATABASE_URL` | The database with the `network` schema. In production: the `network_observatory` login on a read replica. |
| `OBSERVATORY_TOKENS` | none | Role tokens: `admin:<t>,reviewer:<t>,safety:<t>,analyst:<t>`, or per app `reviewer@love:<t>` (also `<t>:reviewer@love`). A role with no app holds for every app (4.1). |
| `OBSERVATORY_TOKEN` | a random admin token printed at startup, when no other sign-in is set | An admin token. Set it to keep the same token across restarts. |
| `OBSERVATORY_TRUST_CF_ACCESS` | off | `1` trusts the Cloudflare Access headers (4.1). Read the warning there first. |
| `OBSERVATORY_ROLES` | none | SSO roles: `email:role@app,...` or `email:role@*` (`email:role` means `@*`). In real mode with SSO the server also reads `platform.staff_roles` every minute. |
| `OBSERVATORY_DATABASE_URL_<APP>` | none | One app's read login (a member of `network_observatory_<app>`), for example `OBSERVATORY_DATABASE_URL_LOVE`. Without it, the shared login reads that app with an `app_id` filter on every query. |
| `OBSERVATORY_PLATFORM_DATABASE_URL` | the real-mode URL | The cross-app person view's login (`network_observatory_cross_app`) |
| `OBSERVATORY_REVIEW_SLA_HOURS` | love 6, career 24, others 12 | The review SLA per app for the health alert, for example `love:6,career:24` |
| `OBSERVATORY_CF_ACCESS_TEAM` | none | The Cloudflare Access team (`<team>` or `<team>.cloudflareaccess.com`). Required with `OBSERVATORY_TRUST_CF_ACCESS=1` (4.1). |
| `OBSERVATORY_CF_ACCESS_AUD` | none | The Access application's audience tag (AUD). Required with `OBSERVATORY_TRUST_CF_ACCESS=1`. |
| `NETWORK_SERVICE_URL` | none | The Network service (6.5). With `NETWORK_SERVICE_TOKEN`, real mode sends review, safety and matching-switch actions to its staff API (4.4). Without both, real mode is read-only. |
| `NETWORK_SERVICE_TOKEN` | none | A token the service lists with the admin role in `NETWORK_SERVICE_TOKENS` **[CREDENTIALS]** |
| `OBSERVATORY_AUDIT_DATABASE_URL` | none | A writable login in role `network_observatory_audit`. Audit rows go to `network.staff_audit` (4.2). |
| `OBSERVATORY_AUDIT_DIR` | `runs/audit` | The folder of the JSONL audit file, when there is no audit database |
| `OBSERVATORY_REAL_ONLY` | off | `1` turns game mode, game commands and the lab off (4.3) |
| `OBSERVATORY_HOST` | `127.0.0.1` | The bind address. Another value prints a warning. Use it only behind an access proxy (deploy.md section 2.6). |
| `OBSERVATORY_ALLOWED_ORIGINS` | none | Comma-separated origins allowed besides the server's own (for example the public hostname behind the proxy) |
| `OBSERVATORY_REVEAL_PII` | off | `1` shows full names, member message bodies and feedback text for everyone. **Local use only.** The server refuses it for a database that is not local, and the banner says so. |
| `OBSERVATORY_ENV_LABEL` | `LOCAL DATABASE` or `PRODUCTION DATA` | The environment banner (for example `STAGING`) |
| `PORT` | 4747 | Port (same as `--port`) |

What real mode never shows without a reveal: phones and emails (never read at all), full names (shown as "First L."), what members wrote (shown as "[member message hidden]" with length and time), feedback text, agent-private facets. Agent texts have phones, emails and canary references masked.

Real mode also reads `network.requests` and, when the Network state exists, the view `network.network_state_console` (trust levels, counters, gate reasons, safety cases, the matching switch, pending deferred sends, each member's age state and opt-ins). "Under 18" follows the Network's age state (its stored state and the `age_unknown`, `age_resolved`, `minor_signal` and `age_conflict` events), with the record age as a fallback. Minor contacts count messages about an opportunity while anyone in it was treated as under 18 at that moment.

Checked locally: without the token `/api/state` returns 401; with it, real mode lists the seeded members and opportunities.

### 4.1 Staff roles and sign-in

Roles: `admin` (everything for its app), `reviewer`, `safety`, `analyst`, `engineer` (simulated worlds only) and `cross_app_safety` (the cross-app person view only). Each role holds for one app (`reviewer@love`) or for every app (`reviewer@*`). What each role can do: [observatory.md](observatory.md) section 9 and [admin-console.md](admin-console.md) sections 4.1 and 4.6.

1. **[CREDENTIALS]** Make one random token per role and app. Keep them in the secret store.
2. Start the server with `OBSERVATORY_TOKENS="admin@*:<t>,reviewer@love:<t>,reviewer@friendship:<t>,safety@*:<t>,analyst@*:<t>"`.
3. Give each person only the token of their role and app. A hiring reviewer never gets a love token.

A token is a shared secret, not a personal account. The audit log shows `token:<role>#<hash>`, not a person. For named staff, use Cloudflare Access:

- Set `OBSERVATORY_TRUST_CF_ACCESS=1`, `OBSERVATORY_CF_ACCESS_TEAM=<team>`, `OBSERVATORY_CF_ACCESS_AUD=<the application's AUD tag>` **[CREDENTIALS]** and `OBSERVATORY_ROLES="ana@example.org:reviewer@love,sam@example.org:safety@*"`. In real mode, rows in `platform.staff_roles` add roles (read every minute).
- The server verifies `Cf-Access-Jwt-Assertion` on every request: the RS256 signature with a key from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached for an hour; an unknown key id fetches the keys again, at most every 30 seconds), the audience, the issuer, `exp`, `nbf` and `iat` (60 seconds of clock skew). Then it takes the email from the token. A request without a valid token gets 401. An email header that differs from the token gets 401. A token without an email (an Access service token) gets 401.
- Without the team and the audience, the server refuses to start.

Missing: a fresh sign-in before a PII reveal. A session lasts as long as the Access token: set the Access application's session duration to 12 hours or less **[FOUNDER]**.

### 4.2 Audit log

The server writes an audit row before it returns member data or does a staff action. If the write fails, the request is refused (503).

| Environment | Sink |
|---|---|
| Local | `runs/audit/audit.jsonl` (the default). Never commit `runs/`. |
| Staging, production | `network.staff_audit`, through `OBSERVATORY_AUDIT_DATABASE_URL` with a login in role `network_observatory_audit` (section 2). Use a different login from the read-only one. |

- An admin reads the log in the Config tab, or with `GET /api/audit?limit=50`.
- Staff reveal one member at a time: `POST /api/reveal {memberId, reason, minutes}` (safety role, at most 15 minutes). The reveal ends at a restart.
- Admins review the reveal log weekly (PRD 35.1).

Checked on 2026-10-07: a safety token read a member, then revealed them. `GET /api/audit` as admin returned both rows (`read_member`, then `reveal` with the reason). A reviewer token got 403 on the reveal.

### 4.3 Real-only server

Set `OBSERVATORY_REAL_ONLY=1` on every staging and production server.

- The server starts in real mode and refuses game mode (`real_only`), the game commands and the lab. It lists no levels.
- The UI hides the mode switch, the game controls and the Lab tab.
- The server never loads game mode or the scenario list: both are imported only when game mode is asked for. The deployed image has no simulator package at all (`deploy/backend/Dockerfile`; `pnpm run sim`, block `ops`, checks it).
- Under `PLATFORM_ENV=staging` or `production`, a real-only server refuses to start without Cloudflare Access sign-in ([deploy.md](deploy.md) 2.6). The token example below is for a local database only.

```bash
OBSERVATORY_REAL_ONLY=1 OBSERVATORY_TOKENS="admin:<t>,reviewer:<t>,safety:<t>,analyst:<t>" \
  NETWORK_DATABASE_URL=postgres://$USER@localhost:54339/network pnpm run observatory --port 4795
```

Checked on 2026-10-07 against the local database: the server printed "(mode: real, real only)"; `POST /api/mode` to game returned `real_only`; `GET /api/lab` returned `enabled: false`; an analyst got 403 on a member.

### 4.4 Staff actions through the Network service

Real mode never writes to the database. Review decisions, safety actions (lift a hold, close a case) and the matching switch go to the Network service's staff API (6.5).

1. Start the service (6.5) on the same database. List a console token with the admin role in `NETWORK_SERVICE_TOKENS` **[CREDENTIALS]**.
2. Start the Observatory with `NETWORK_SERVICE_URL=http://127.0.0.1:4848` and `NETWORK_SERVICE_TOKEN=<that token>`.
3. The Review tab, the Safety tab and the Config tab's matching switch now act. Each action checks the staff member's own role in the Observatory and writes the Observatory's audit rows first. The service checks its token, runs the Network's own checks under its lock, and writes `network.staff_audit` and the Network's logs.
4. A refusal shows the Network's reason (for example `not_in_review`, `matching_paused`, `already_closed`). After each action, real mode reads the database again.
5. The alerts strip shows the service's health: unreachable (bad), the last tick late (warn after 5 minutes, bad after 15), messages the channel refused or holds, and one line when all is well.

The reviewer of record is the person. The Observatory sends the signed-in person in the `X-Network-Staff-Id` header, the app in `?app=` and `X-Network-App`, and its own audit row names them ([admin-console.md](admin-console.md) 4.6). The service takes the header only from a request with `NETWORK_SERVICE_CONSOLE_TOKEN` and records that person in `network.staff_audit`. It ignores the header from any other token.

### 4.5 Gate and safety steps through the console

These steps change a gate or a safety state, or read the queues behind them. Use the console for each of them. When `NETWORK_SERVICE_CONSOLE_TOKEN` is set, the service refuses every one of these steps without the console's named person (403 `named_reviewer_required`; [staff permissions](../spec/staffPermissions.md), "The staff API takes a step that needs a person only from a named person"). The review desk steps are the exception (owner answer 2026-11-23): a review decision on a held item, stopping an approved item and the judged list also take a shared reviewer token, which is recorded as itself (`token:<role>#...`).

| Step | Console route (`?app=<app>`) | Service route | Role |
|---|---|---|---|
| Read postings | `GET /api/staff/postings` (`managerId` optional) | `GET /postings` (career) | reviewer or admin |
| Save a posting | `POST /api/staff/postings` | `POST /postings` (career) | admin |
| Close a posting | `POST /api/staff/postings/:id/close` | `POST /postings/:id/close` (career) | admin |
| Verify an employer | `POST /api/staff/employers/:memberId/verify` `{company, note}` | `POST /employers/:id/verify` (career) | admin |
| Home-help queue | `GET /api/staff/home-help` | `GET /safety/home-help` | safety |
| Home-help decision | `POST /api/staff/home-help/:planId` `{action, revision, helperIds?}` | `POST /safety/home-help/:planId` | safety |
| Member invitation queue | `GET /api/staff/member-invitations` | `GET /review/member-invitations` | reviewer or safety |
| Member invitation decision | `POST /api/staff/member-invitations` `{id, decision}` | `POST /review/member-invitations` | reviewer or safety |
| Seed invitation batch | `POST /api/staff/invite/seed` (the seed batch) | `POST /apps/:app/invite/seed` | admin |
| Verify a member | `POST /api/staff/members/:memberId/verify` `{check, result, note}` | `POST /members/:id/verify` | safety |
| Staff invite | `POST /api/staff/invite` `{phone}` | `POST /invite` | admin |
| Agent signals | `GET /api/staff/signals` | `GET /signals` | reviewer or safety |
| Agent signal decision | `POST /api/staff/signals/:id` (the decision) | `POST /signals/:id` | safety |
| Open a privacy request | `POST /api/staff/privacy/requests` `{reason, phone, operation, scope?, app}` | `POST /privacy/requests` | admin for all apps |
| Confirm a privacy request | `POST /api/staff/privacy/requests/:id/confirm` `{reason, phone, personId, code}` | `POST /privacy/requests/:id/confirm` | admin for all apps |
| Privacy replay after a restore | `POST /api/staff/privacy/replay` `{reason}` | `POST /privacy/replay` | admin for all apps |
| Held relay items (selected photos only; no relay text since owner decision 2026-11-22, D18) | `GET /api/held?queue=relay`, `POST /api/held` | `GET /staff/relay/held`, `POST /staff/relay/:id/release\|reject` | safety |
| Review decision | `POST /api/control` `{type: "review", oppId, ...}` | `POST /review/:oppId` | reviewer |
| Safety decision | `POST /api/safety` `{action: hold\|ban\|dismiss\|lift\|close\|clear_minor, ...}` | `POST /safety/hold\|ban\|dismiss\|lift\|close\|clear-minor` | safety |

Procedure:

1. Sign in to the console as yourself (Cloudflare Access in staging and production). The console checks your own role for the app before it sends the step. A role for another app does not count, and a privacy step needs admin for all apps.
2. The console writes its audit row first (`step_<name>`, a `requested` row and then a `result` row for a change), then sends the step with the console token and your id. A step whose audit row cannot be written is refused.
3. The service answers with its own reason, which the console passes through (for example `company_and_note_required`, `plan_unavailable`, `invitation_review_unavailable`, `reason_required`). The service writes `network.staff_audit` with your id.
4. If the console is down, wait or fix the console. A shared-token call is refused for these steps on a service with a console token. A service without `NETWORK_SERVICE_CONSOLE_TOKEN`, in any environment, takes the step from a shared token and records the token as the actor.

Checked by `apps/observatory/test/staff-steps.integration.test.ts`.

Checked on 2026-10-07 (`apps/observatory/test/real-service.test.ts`): a two-day simulated run written to a test database; the real service on it; a reject from real mode reached the service with the staff id and was read back from `network.review_items`; a second decision on the same item came back `not_in_review`; a case closed and the matching switch went off through the service; with the service stopped, the strip showed `service_down` and actions answered `service_unavailable`.

## 5. Shadow engine runs

PRD 34.6: before proactive matching starts in a city, the engine runs in shadow mode on real seed data for at least two weeks, and reviewers label its proposals.

In real mode, the **Run engine (shadow)** button (or `POST /api/control` with `{"type":"shadow_run","city":"nyc"}`) does this:

1. Builds a `WorldSnapshot` from the database (read-only).
2. Runs engine-v1 with the same code as the simulator.
3. Shows the proposals as ghost arcs and in the run inspector.

It writes nothing. Checked locally: the call returned `{"ok":true,"data":{"proposals":12}}`.

Today shadow proposals are not sent to a review queue. To label them, a reviewer needs a review-queue write path (section 6).

## 6. The review queue in production

### 6.1 What exists

- The ConsentNetwork review gate: `reviewQueue()`, `decide()` (approve, reject, edit, re-roll), the re-check on approval, the matching switch, and safety `liftHold()` and `closeCase()` ([network.md](network.md) sections 2 and 6.2.1). The mode defaults to `"human"`, and the member count never changes it.
- The stored state: `PgStore`, `runTick()` and `runStored()` (6.2).
- The Observatory review screen with edit, re-roll and time spent, in game mode, and in real mode through the service (4.4).
- `network.review_items` and `network.requests`. Real mode reads them and never writes them.
- Staff roles, Cloudflare Access sign-in and the audit log (section 4).
- The production service (`packages/network/service`, 6.5): the tick loop, the inbound webhook and the staff API for review, safety and the matching switch.

### 6.2 The Network's stored state and the tick lock

`packages/network/src/store.ts`:

- `new PgStore(url, "ntwrk:nyc")` connects with the Postgres client (the default id is `ntwrk:nyc`; a legacy id `"nyc"` belongs to ntwrk). `await store.migrate()` applies `network-state.sql`. Each save sets `app.app_id` for its transaction.
- `await runTick(net, store, now)` takes `pg_try_advisory_lock(hashtext('network-tick-ntwrk:nyc'))` on one connection (one lock per network id). If another process holds it, the call returns false and does nothing. Otherwise it loads the newest `network.network_state` (on every call), runs `tick(now)`, saves, and releases the lock in `finally`.
- `await runStored(net, store, fn)` takes the same lock with `pg_advisory_lock`: it waits instead of skipping. Then it loads, runs `fn(net)` and saves. Use it for every inbound message (`n => n.onInbound(msg)`) and every staff action.
- `save()` writes the JSON and upserts `network.opportunities`, `network.participations`, `network.review_items` and `network.requests` in one transaction. It rewrites the participations of each opportunity (a re-roll changes them) and deletes rows the state no longer holds (an under-13 decline).
- There is no review mode (owner decisions D15 to D17 of 2026-11-22). The review judge comes from the service, never from stored state; each stored approval names its approver (`judge` or `staff`).

**Caution:** do not call `onInbound()`, `tick()` or a staff action on the Network directly in production. Use `runTick()` or `runStored()`. A change made outside them is not saved, and the next stored unit of work loads over it.

Tested: `packages/network/test/store.test.ts` (integration suite) runs save, load, row counts, row deletion, participations after a re-roll and after an under-13 decline, the lock (a second holder gets nothing), `runTick`, a restart from stored state in the NYC world, and two Networks on one store (a STOP survives the other's tick) against a per-process database on the :54339 cluster: `node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run --project integration packages/network/test/store.test.ts`.

### 6.3 How a reviewer works in production

**The review judge decides every item; a reviewer acts only on the items it holds** (owner decisions D15 to D17 of 2026-11-22), through the service's staff API (6.5), from the Observatory's real mode (4.4) or directly. Nothing is deployed. A reviewer can do these things:

1. Train in game mode: `pnpm run observatory`. The stand-in judge holds some items; use the Review tab (Approve, Edit, Re-roll, Reject; keys in [observatory.md](observatory.md) section 7).
2. Watch real data in real mode: the review items, their decisions, edits, re-rolls, time spent and invalidations.
3. Decide in real mode with `NETWORK_SERVICE_URL` set (4.4), or directly: `GET /review` (held items), then `POST /review/:oppId` with a reviewer token (6.5). Read the judge's decisions with `GET /review/judged`, and stop an approved item before its reveal with `POST /review/:oppId/stop`.

The flow:

1. The reviewer signs in to the Observatory through Cloudflare Access with the reviewer role (4.1).
2. The Review tab lists the items that wait, oldest first, with the SLA countdown. Real mode reads them from `network.review_items`.
3. The reviewer approves, edits, re-rolls or rejects. The Observatory checks the reviewer role and writes its own audit row, which names the person. Then it calls `POST /review/:oppId` on the service with the console token, the seconds spent, and the person in `X-Network-Staff-Id`.
4. The service checks the token's role. Under the lock, it loads the newest state and calls `decide()`. The Network runs the checks again. A refusal or an invalidated approval comes back with its reason code (HTTP 409).
5. The service writes a "requested" row and a "result" row to `network.staff_audit` and logs `review_decision`. The reviewer of record is the person in `X-Network-Staff-Id`, which the service accepts only from a request with the console's own token (`NETWORK_SERVICE_CONSOLE_TOKEN`). The review decision is a console step in `serviceStaffStep` (`DecideReviewItem`). A shared reviewer token (or the console token without a person) can also decide a held item, in any environment: the service ignores `X-Network-Staff-Id` from it and records the token as the reviewer of record (`token:<role>#...`). Use this when the console is down. Set the console token on every service that the console calls.
6. The next tick (at most one minute later) sends the first probe in that member's send window ([network.md](network.md) 4.1 and 6.4). Real mode shows it after its next poll.

An item that nobody decides expires at its SLA (12 hours, or 1 hour for a same-day item). Nobody is contacted.

### 6.4 What is missing before review can work on real members

1. Built: the production matcher process and the Network admin API (6.5).
2. Built: the Observatory calls the admin API (4.4). The service records the signed-in person in `X-Network-Staff-Id` as the reviewer of record when the request carries `NETWORK_SERVICE_CONSOLE_TOKEN`. The console steps in `serviceStaffStep` that need a person refuse a shared token (403 `named_reviewer_required`), for example `POST /safety/hold`, `/safety/ban`, `/safety/dismiss`, `/safety/lift`, `/safety/close` and `/safety/clear-minor` (`DecideSafetyCase`). Checked by `apps/observatory/test/staff-steps.integration.test.ts`.
3. Built: JWT verification for Cloudflare Access (4.1). Missing: a fresh sign-in before a PII reveal.
4. Decided: the Eliza gateway owns STOP, START and HELP on the Blooio line and routes the first message by keyword (PRD 40.3). This service answers them only inside the gateway's signed `/internal/turn` (6.5).

Until these exist, do not connect the ConsentNetwork to a real channel.

### 6.5 The production service

`packages/network/service/` ([README](../packages/network/service/README.md)). Nothing is deployed. One process runs one network per row of `platform.networks` (`ntwrk:nyc`, `love:nyc`, `career:nyc`, `friendship:nyc`) and serves the public API for the four sites. The deployable entry point is `deploy/backend/server.ts` ([deploy.md](deploy.md)). Local dev for everything at once: [runbook-platform.md](runbook-platform.md).

**Caution:** run it only against a database you may write to. It writes `network.network_state`, the console tables, `network.messages`, `network.events`, `network.staff_audit` and the `platform` tables (people, memberships, consent events, sessions). Do not point it at the shared dev database `network` while other work uses it. Use a database of your own on the :54339 cluster.

```bash
# One tick of every network against a scratch database (migrated as in 1.1), then exit.
PLATFORM_ENV=dev NETWORK_DATABASE_URL=postgres://$USER@localhost:54339/<your db> node --import tsx --env-file-if-exists=.env packages/network/service/main.ts --once --dry-run

# The service: each network ticks every minute; webhooks and the staff API on 127.0.0.1:4848; the public API on 127.0.0.1:8790.
PLATFORM_ENV=dev NETWORK_DATABASE_URL=... NETWORK_SERVICE_TOKENS="admin:<t>,reviewer:<t>,reviewer@love:<t>,safety:<t>,analyst:<t>" BLOOIO_WEBHOOK_SECRET=whsec_... \
  node --import tsx --env-file-if-exists=.env packages/network/service/main.ts
curl -H "Authorization: Bearer <reviewer token>" http://127.0.0.1:4848/review                       # The Network
curl -H "Authorization: Bearer <reviewer@love token>" 'http://127.0.0.1:4848/review?app=love'      # or /apps/love/review
curl -X POST -H "Authorization: Bearer <reviewer token>" -d '{"decision":"approve","secondsSpent":40}' http://127.0.0.1:4848/review/<oppId>
curl -H "Authorization: Bearer <any token>" 'http://127.0.0.1:4848/health?app=love'
```

The service checks that the schemas exist at start. It does not migrate. It reads `platform.networks` and `platform.apps` at start. Options: `--once` (one tick of every network, deliver, exit), `--dry-run` (always the dry-run adapter), `--port N`, `--host H`, `--api-port N`. Without `--once` each network ticks every minute (fixed) and the service serves HTTP.

Checked on 2026-10-08 on a migrated scratch database: `--once --dry-run` printed one line per network (`network love:nyc: sends dry-run, review "human", matching not allowed (platform.networks)`; ntwrk and friendship (then `buddies`) `matching allowed (the admin switch decides)`), warned that `NETWORK_SERVICE_TOKENS` and `BLOOIO_WEBHOOK_SECRET` were not set, and printed `tick done` for all four networks. The current service prints `matching not allowed (registry row)` for this case.

| Variable | Default | What it does |
|---|---|---|
| `NETWORK_DATABASE_URL` | `DATABASE_URL` | Postgres with the `network` and `platform` schemas. A login that can read and write them (the service login, deploy.md section 2.1). Required. |
| `NETWORK_SERVICE_TOKENS` | none | Staff role tokens, `admin:<t>,reviewer:<t>,safety:<t>,analyst:<t>` (the Observatory's scheme), or per app `reviewer@love:<t>`. Without them, every staff route answers 401. **[CREDENTIALS]** |
| `NETWORK_SERVICE_AUDIT_DATABASE_URL` | the database URL | The login that writes `network.staff_audit` |
| `NETWORK_SERVICE_HOST`, `NETWORK_SERVICE_PORT` | `127.0.0.1`, `4848` | The bind address. Another host prints a warning. |
| `NETWORK_SERVICE_INSTANCE` | the process id | The instance name, shown as the lock holder in `/health` |
| `NETWORK_SEED` | 1 | The seed of the Network's own random choices |
| `BLOOIO_WEBHOOK_SECRET` | none | Checks the `X-Blooio-Signature` of the shared line's webhook (`/webhooks/blooio`). Without it, that webhook answers 503. **[CREDENTIALS]** |
| `<APP>_BLOOIO_WEBHOOK_SECRET` | none | One app's line (`/webhooks/blooio/<app>`), for example `LOVE_BLOOIO_WEBHOOK_SECRET`. Without it, that path answers 503. **[CREDENTIALS]** |
| `BLOOIO_API_KEY`, `BLOOIO_FROM` | none | The Blooio key and the sending line (E.164; `BLOOIO_FROM_NUMBER` is an alias). Needed with `NETWORK_CHANNEL=blooio`. **[CREDENTIALS]** |
| `NETWORK_CHANNEL` | unset (dry-run) | The send channel and the live-send gate (below): it alone makes sends real. `blooio` uses the direct Blooio adapter. `eliza_cloud` sends through Eliza Cloud delivery (`NETWORK_CLOUD_DELIVERY_ORIGIN`, `BLOOIO_FROM`, `SERVICE_TURN_SECRET`); the gateway owns inbound. `--dry-run` always wins. **[FOUNDER]** |
| `PLATFORM_API_PORT` | 8790 | The public API for the sites (`--api-port`) |
| `PLATFORM_HASH_KEY`, `OTP_PROVIDER`, `TWILIO_*`, `TURNSTILE_SECRET_KEY`, `NODE_ENV`, `PLATFORM_ENV` | see [runbook-platform.md](runbook-platform.md) section 5 | The hash key (required in production), web login codes, bot check, production mode **[CREDENTIALS]** for the keys |

**Live sends.** **Warning:** a live send texts a real phone. Do not set `NETWORK_CHANNEL` without the founder's approval for that exact launch.

- The default adapter is dry-run: each message is stored in `network.messages` with status `dry_run`. Nothing leaves the machine.
- `NETWORK_CHANNEL=blooio` uses the Blooio adapter: the prototype's `OutboundQueue` with `blooioRecipientPolicy` and `forbiddenProvider` ([network.md](network.md) 6.5).
- The configured channel alone decides real sends, for every app (spec/bootPolicy.md; owner decision 2026-11-22 removed `BLOOIO_ALLOW_SEND`, `NTWRK_LIVE_APPROVED` and `<APP>_LIVE_APPROVED`). A channel without its credentials (`BLOOIO_API_KEY` and `BLOOIO_FROM` for `blooio`) refuses to start. `--dry-run` keeps every send dry-run.
- A person cap holds across apps: at most 3 proactive messages a day for one person. A send over it gets `refused_person_cap`.
- At start the service prints the send mode: `dry-run`, `blooio` or `eliza_cloud`.

Staff API (send `Authorization: Bearer <token>`; admin for an app passes every role check for it). Name the network with `?app=<app>` (and `&city=`) or `/apps/<app>/<route>`; without it, the route is The Network's. A token holds a role for one app (`reviewer@love`) or every app (`reviewer`):

| Route | Role | What it does |
|---|---|---|
| `GET /health` | any | Last tick, lock holder, matching switch, backlog (review, overdue, deferred, waiting sends), refusals |
| `GET /review` | reviewer, safety | The review queue, oldest first |
| `POST /review/:oppId` | reviewer | `{decision: "approve" \| "reject" \| "edit" \| "reroll", reason?, note?, secondsSpent?, explanations?, objective?, swapOut?}` |
| `POST /safety/lift` | safety | `{memberId, note?}` |
| `POST /safety/close` | safety | `{caseId, note?}` |
| `POST /matching` | admin | `{on: true \| false}`. 409 `matching_not_allowed` for a network that `platform.networks` keeps off. |
| `POST /webhooks/blooio` | Blooio signature | The shared line: routed by `platform.app_lines`, then a keyword, then the member's app, then The Network. Bad signature 401, bad JSON 400, no secret 503. |
| `POST /webhooks/blooio/<app>` | that app's signature | One app's line |
| `/review-mode` | none | Always 404 |

- A refused action answers 409 with the Network's reason (for example `not_in_review`, `matching_paused`, `participant_minor`).
- Every staff action writes a "requested" row and a "result" row to `network.staff_audit`, and the Network logs it (`review_decision`, `safety_action`, `matching_switch`).
- A new stored state starts with matching off. An admin turns it on with `POST /matching {"on": true}` **[FOUNDER]** (spec/product/pilot.md).
- There is no review mode. A staging or production start needs an API key for the judge and recommender providers; the review judge and the engine judge are always on (owner decisions D15 to D17 of 2026-11-22).
- `/health` is for the heartbeat alert (PRD 35.2). Use the analyst token for the monitor.
- STOP, STOP ALL, START and HELP: the service answers them through the platform consent ledger (`platform.consent_events`) with the app's own texts. STOP and STOP ALL stop every app, on the shared line and on an app's own line (owner decision 2026-11-22 removed `PLATFORM_STOP_SCOPE`). Each one also sets `network.members.opted_out` and pauses the membership. "leave <app>" leaves one app. The one word "cancel" is a STOP keyword. With `NETWORK_CHANNEL=eliza_cloud` the Eliza gateway owns the line: this service answers these keywords only inside the gateway's signed `/internal/turn`, and `/webhooks/blooio` answers 404 `webhook_not_served`.

Checked on 2026-10-07 on a scratch local database: `--once --dry-run` ticked and saved the state. In service mode, a signed webhook from a seeded member got a `dry_run` welcome row, `/review-mode` answered 404, and `GET /review` wrote a `read_review_queue` row to `network.staff_audit`.

Checked again on 2026-10-07, later, on a new scratch database (both schema files, then dropped): `--once --dry-run` printed `sends dry-run, review "human"` and `tick done`. In service mode on port 4861: `/health` with no token gave 401 and with the analyst token gave `matchingEnabled: false` and the backlog; `GET /review` with the analyst token gave 403 and with the reviewer token `{"ok":true,"items":[]}`; `/review-mode` gave 404; `POST /matching {"on":true}` as admin gave `{"ok":true}`; an unsigned webhook gave 401.

## 7. Deployment

The earlier standalone plan in this section (a separate matcher worker, a `network_rw` login, a Worker for the Blooio webhook, no connectors) was removed on 2026-11-18 because the code no longer follows it. Use these sources:

- [deploy.md](deploy.md): the backend on Railway (`deploy/backend/server.ts`, one process for every network, the public API, `/internal/*` and the MCP server), its variables, the first deploy (the service login is created from `NETWORK_DATABASE_URL`), the four Pages sites, the go-live checklist (section 6), roll back (sections 2.7 and 3.2), monitoring and backups. What makes sends real is in deploy.md section 6.
- [spec/product/pilot.md](../spec/product/pilot.md): the launch gates (the committed adult cohort; sends are live from the first deploy, owner decision 2026-11-22).
- Sections 4 and 6 of this runbook: the Observatory in real mode and the review desk.

## 8. Backups, the restore drill and alerts

The jobs and their variables are in [deploy.md](deploy.md) sections 7 and 8. This section says what a person does.

### 8.1 What is backed up

| Backup | Where | How often | Kept |
|---|---|---|---|
| Railway volume backup | Railway → Postgres → Backups | Daily (Railway's schedule) | Railway's retention |
| Logical dump (`deploy/backup/backup.ts`) | The private R2 bucket `ntwrk-backups`, `<BACKUP_PREFIX>/<UTC time>/` | Daily at 07:15 UTC (cron service `backup`) | 35 days (bucket lifecycle rule) |

`manifest.json` records the exact row counts for tables in `network`, `platform`, `notify`, `oauth`, and `public`. New manifests also record counts for `analytics` and any legacy `marketing` tables in `additionalRowCounts`. The counts and dump use the same Postgres snapshot. A restore checks both fields when present. For an older manifest it checks the five original schemas.

### 8.2 The restore drill (monthly, and before launch) **[CREDENTIALS]**

Do this once before the first real member joins, then on the first working day of each month. Write the result in the incident log.

**Caution:** the dump holds member data. Restore it only into a new scratch database on a disposable Postgres server that you can reach privately. Use an encrypted machine for the drill.

1. Pick the newest backup. Railway → service `backup` → the last run's log shows `"msg":"backup uploaded"` with its `prefix`.
   - For `--r2 latest`, copy `BACKUP_PREFIX` from the `backup` service variables. The production service currently uses `prod`. If the variable is unset, use `postgres/<PLATFORM_ENV>` for the backup service's environment. To choose a specific dump, pass the full prefix from its upload log to `--r2`.
   - Use your existing private backup bucket credentials. Match the disposable server and client tools to the backup server's Postgres major version.
2. Restore it into a new database with a dated name. Set `RESTORE_DATABASE_URL` to the owner login on the disposable server. For a local server, use its loopback address. Check the row counts.

   ```bash
   RESTORE_DATABASE_URL=... BACKUP_R2_ACCOUNT_ID=... BACKUP_R2_BUCKET=ntwrk-backups \
   BACKUP_R2_ACCESS_KEY_ID=... BACKUP_R2_SECRET_ACCESS_KEY=... BACKUP_PREFIX=... BACKUP_ENCRYPTION_KEY=... \
     node --import tsx --env-file-if-exists=.env deploy/backup/restore.ts --r2 latest --db restore_drill_$(date -u +%Y%m%d)
   ```

   The drill restores with `--no-owner --no-privileges` and never runs `roles.sql`, so it cannot change a role or a grant of the production server. Do not add `--roles` or `--keep-privileges` for a drill.

3. The drill passes when the last line is `"msg":"restore checked"` with `"mismatches":0` and the exit code is 0. Write down the backup time, the manifest table and row totals, and the time the restore took.
4. Spot check in the scratch database: `select count(*) from platform.people;`, `select max(saved_at) from network.network_state;` (close to the backup time), `select id, applied_at from public.__migrations order by applied_at desc limit 3;` (the current migrations).
5. Also restore the newest Railway volume backup once a quarter (Railway → Postgres → Backups → Restore, into a new service), and run the same spot checks.
6. Drop the scratch database: `drop database restore_drill_<date>;`. Delete any downloaded file.
7. Fail: open an incident. Until a drill passes, a new member wave waits **[FOUNDER]**.

`pnpm run sim` (block `ops`) runs the same backup and restore against a seeded database on the dev Postgres (`:54339`) as a tracked gate, so a change that breaks the scripts shows up before a drill.

### 8.3 Restore for real (data loss or corruption) **[FOUNDER]**

1. Stop the backend's ticks: set the `backend` service's replicas to 0. Nothing is sent while it is stopped.
2. Restore into a new database, as in 8.2 step 2, with `--db network_restored_<date> --keep-privileges --replay` (the service and console logins need their grants; `--replay` carries the erasures, STOPs, leaves and bans made after the backup from `RESTORE_SOURCE_DATABASE_URL`, or use `--source-lost`: runbook-privacy.md section 3). The backend runs the queued replay when it starts in step 5 (runbook-privacy.md section 3); `POST /privacy/replay` is only for items that stay open. Pick an upload from before the problem. Pass its full prefix from the backup log to `--r2`. Add `--roles` only when the target is a new, empty server: the script refuses it on the source server.
3. Check: `"mismatches":0`, and the spot checks of 8.2 step 4.
4. In the restored database, create the service and console logins again only if they do not exist on that server (the dump keeps the roles without passwords). Set new passwords and update the variables.
5. Point `NETWORK_DATABASE_URL`, `MIGRATION_DATABASE_URL` and the console's URLs at the restored database. Start the backend (replicas 1). The boot log must show `applied: 0` (or only the migrations newer than the backup).
6. Write down what was lost: everything after the backup time. Members who wrote in that window may need a reply by hand.

### 8.3.1 Managed Railway point-in-time recovery **[FOUNDER]**

Use this procedure in place of step 2 when the original database can still supply privacy changes. Keep the restored service private and leave application connection settings as they are until the normal cutover step.

1. Check the archive coverage for the exact Postgres service. Select a time within that coverage, before the incident, and record it in UTC. Railway restores that point into a new service alongside the original. [Railway point-in-time recovery](https://docs.railway.com/volumes/point-in-time-recovery)

   ```bash
   railway postgres pitr status --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT" --service "$SOURCE_POSTGRES_SERVICE"
   railway postgres pitr restore --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT" \
     --service "$SOURCE_POSTGRES_SERVICE" --at "$RECOVERY_TIME_UTC" --new-service-name "$PITR_FORK_SERVICE"
   ```

2. Wait for the new service to finish recovery and verify that its data matches the chosen time. In the selected Railway environment, confirm that the original and recovered Postgres services have different service IDs. Before running either command below, compare the host, port, and database in each URL with the connection settings for the exact Railway service.

   | URL variable | Railway service | Database |
   |---|---|---|
   | `PITR_FORK_DATABASE_URL` | Recovered service | Recovered application database |
   | `PITR_FORK_ADMIN_URL` | Recovered service | An existing database for the owner connection that creates the scratch database |
   | `ORIGINAL_DATABASE_READ_URL` | Original service | Original application database |

   Use the same private host and port for both recovered service URLs. Use one host, port and database in each URL. Clear `PGHOSTADDR` and `PGSERVICE` before running the commands. Stop if any binding is wrong or cannot be verified. Record both service IDs, the chosen recovery time, and the result of each check in the private incident log. Keep connection URLs and credentials out of the log.

   Use the Postgres client tools for the server's major version. In the private encrypted work area, take a local logical dump. Read the dump directory from the `backup kept locally` log line. Record the later logical dump time separately from the chosen recovery time.

   ```bash
   BACKUP_DATABASE_URL="$PITR_FORK_DATABASE_URL" node --import tsx deploy/backup/backup.ts --local --out "$PITR_PRIVATE_DIR"
   ```

3. Restore that dump into a new database on the restored service. Use its owner connection for `RESTORE_DATABASE_URL`. For `RESTORE_SOURCE_DATABASE_URL`, use a login that can read the original application database's privacy records in section 3 of the privacy runbook. The restored service already has its database roles. The `--managed-pitr` check rejects a dump or reader that conflicts with the verified bindings before it creates the scratch database. Keep the separate Railway service ID check in step 2.

   ```bash
   RESTORE_DATABASE_URL="$PITR_FORK_ADMIN_URL" RESTORE_SOURCE_DATABASE_URL="$ORIGINAL_DATABASE_READ_URL" \
     node --import tsx deploy/backup/restore.ts --from "$PITR_DUMP_DIR" --db "network_restored_$(date -u +%Y%m%d)" --keep-privileges --replay --managed-pitr
   ```

4. Check `restore checked` for zero count mismatches, record the `privacyReplay` counts, and run the spot checks in section 8.2. Follow steps 4 to 6 above using the new database that received replay. Start the lost window in step 6 at the chosen recovery time. Confirm the backend startup replay result, then remove the local dump. If the original database cannot be read, use the existing source-lost procedure in [the privacy runbook](runbook-privacy.md#3-a-restore-for-real-replay-the-privacy-changes) and use the chosen recovery time in its records. The restore log's `backupAt` is the later logical dump time.

### 8.4 When an alert arrives

| Alert | First step |
|---|---|
| Uptime monitor down, or heartbeat missing | Railway → `backend` → Deployments and logs. A crash loop: roll back (deploy.md 2.7). A database error: Railway → Postgres. |
| `tick_late:<network>` | The deploy log: `tick failed` lines, or `tick skipped: another instance holds the lock` with no tick stored (a stuck replica holds the lock: restart that replica). |
| `send_failures:<network>` | `/ops/metrics` shows the outcomes. Check Blooio's status and the line's health. Over 2% for a day is a pause condition in the pilot (mvp-plan). |
| `review_sla:<network>` | Open the console's Review tab for that app. Items past the SLA expire unsent; nobody was contacted. |
| `safety_minor:<network>` or an urgent `safety_report` | The safety on-call opens the console's Safety tab now. Hold first, then decide (admin-console.md 3.7.1). |
| `safety_signal:<network>` | The safety on-call reads the waiting signals (service `GET /signals`) and decides each one. |
| `line_safety` | Open the Blooio dashboard for the line and read the safety notice. Texts wait (nothing is lost; compliance texts still go). Tell the founder; do not send from another number. |
| `leak_review:<app>` | A safety reviewer opens the console's held texts and releases or drops each one with a reason. |
| `turn_unconfirmed` | The Eliza Cloud gateway took handled turns but sent no receipt (or only an `unknown` one) for their replies, or it reported a STOP or other compliance reply as `rejected`: 2 minutes for a turn with a STOP or other compliance reply, 15 minutes for others, over the last 24 h. Bad means a STOP, START, HELP, leave or the Eliza notice may not have reached the person. The consent change itself is already in force in the backend and in the gateway's send fence. Check the gateway logs for failed `POST /internal/turn-receipt` calls and the backend log for `receipt_conflict` or `route_authority_invalid` answers. Tell the gateway owner. If a STOP confirmation did not go out (a `rejected` compliance receipt is final and stays in the count until it is 24 h old), do not send one from another number; record it in the incident log. |
| `turn_unresolved` | A signed turn did not complete: it failed after its effects committed, or its worker stopped (`[alert] signed turn ... lost its claim`). It keeps no text, so treat each one as a possible STOP: it is always bad after 2 minutes. Find the ids with the read-only login: `select id, status, arrived_at from platform.inbound where request_hash is not null and sender_hash is not null and handled_at is null and status in ('unresolved','processing') order by arrived_at`. A turn that was handled and later erased (a forgotten invitee's notice) is not counted. Read the backend log around `arrived_at`, then release each sender with `POST /inbound/resolve {"id": "<id>"}` (role `admin@*`; audited). The alert resolves when no such turn is left. Retention deletes a stuck turn's tombstone after the inbox retention plus `turnTombstoneKeepMs`, so resolve each one before then. |
| `deliver_unknown` | A queued delivery (Eliza Cloud deliver or Blooio) has an unknown acceptance and waits for a receipt lookup: 2 minutes for a compliance text, 15 minutes for others. Do not resend. Check Eliza Cloud's or Blooio's status. The queue looks the receipt up with the same key, and after 6 hours ends the row as `failed_unknown` (it then counts in `send_failures`). Bad means a compliance text may not have gone out. |
| `turn_read` | The backend could not read `platform.inbound` or `platform.outbound` for the turn watch. Check the database and the grants of the backend's login (`GET /ops/metrics` shows the error in `turns`). |
| `bias_report:<network>` | An admin or analyst opens the bias panel (Metrics) and records what to do in the incident log. |
| `precision:<network>` | Shadow precision (person decisions approved without edits, 7 days, at least 20 decisions) is under the 80% gate (PRD 32.8). Do not switch matching on for that app. The reviewers and an analyst read the rejected items' reason codes in the Review tab; the console scorecard row "Shadow precision" shows the same number over the whole period. |
| `queue_outbound` or `queue_review` | Check the review staffing, and Blooio for held or deferred messages. |
| Backup heartbeat missing (`BACKUP_HEARTBEAT_URL`) | Open the scheduled `backup` run for that environment. Use the [backup log checks](deploy.md#81-the-backup-job) to find whether the job, upload, or monitor needs attention. Tell the founder after two days without a backup. |
| `budget:*` | The console's Metrics → Cost panel shows which kind grew. Tell the founder at 100%. |

## 9. Membership rules staff must know

### 9.1 A held person can still join an app (founder minors rule)

Checked on 2026-10-09 against `packages/platform/src/accounts.ts` (`join` and `joinLocked`). This is the intended behavior under the founder's rule "minors (13-17) join all apps but are never matched" (owner decision 2026-11-22: except friendship introductions on friends.help and in the ntwrk `Friend` lane between teen-ready people aged 13 to 18 born at most 2 calendar years apart, on from the start until staff stop them; [network.md](network.md) 6.3):

- **Join refuses** only these: a number on hold for review (a recycled number, `seen()`), a banned number or person (`banned()`, by phone hash or person, on every app), an under-age join (the lowest age ever stated for the phone or the person, under the app's join age), and an invite-only app without an invite. The answers are `review`, `under_age` and `invite_only`; a ban reads as `review`.
- **Join does not refuse** a person whom staff hold for safety (`POST /safety/hold`), a person with an open minor signal or minor report, or a minor (13-17). They join, and the rule that protects others is matching: they are never matched or connected, except in a teen friendship introduction on friends.help or in the ntwrk `Friend` lane while staff have not stopped teen introductions. An open minor signal, a minor report or a safety hold keeps a person out of that too (not teen ready). A minor is never matched as an adult because age is a person-level fact: the lowest age ever stated for the person or the phone is the new member's age on every app (`age.effective`).
- **Gap (owner: the service, `packages/network/service/service.ts` `joined()`):** a safety hold and a minor signal are kept by each app's Network, not by the person. A person held on slop.date who then joins peon.biz or friends.help gets a new member there that is not held, so that member can be matched on the new app. The same is true for a minor signal on one app while the record age says adult. Until the service copies the hold (and an open minor signal) to the new member at join, staff who hold a person must also check the person's other apps after any later join: `POST /safety/hold` with `safety@*` holds every live membership of the person at the time of the hold only. The proposed patch is in the #11 adversarial review results.
- A ban is different: it is refused at join on every app, and the person's numbers are suppressed.

### 9.2 A member changes their own number (PRD F25)

The member tells their agent; the skill gives them the one-purpose link `https://<domain>/phone` (spec/phoneChange.md; the sites have no settings page). That page calls `POST /api/me/phone/start`, then `POST /api/me/phone/confirm`; `accounts.ts` `startNumberChange` and `confirmNumberChange`):

1. The member signs in on the current number: a platform code on an OTP site, or a Cloud phone proof on a Cloud sign-in site (`/api/auth/cloud/start` with `returnPath` `/phone`). The change starts only within 10 minutes of that sign-in (the confirmation from the existing number). After that the API answers 403 `reauth`. A member who no longer has the current number writes to help@ntwrk.party.
2. A code goes to the new number through the same OTP service and limits as a login (Twilio Verify in production), at most 3 changes started per person a day. The answer is the same whether or not the new number is known.
3. The member types that code within 15 minutes. Only then is the new number checked: a banned new number answers `review`, a number that belongs to anyone (a member, a number on hold) answers `number_in_use`, and nothing moves.
4. The move, in one transaction (`PgPeopleStore.movePhone`): the phone identity, the consent history (copied to the new number, then the old number's rows deleted; a STOP from the new number that is newer still wins), the person's keyed phone hash (linked agents' OAuth grants move with it), and the age floor (the lowest of both numbers). The old number's sessions, codes and pending text flows end. Messages still waiting in the outbound queue for the old number end unsent (`suppressed_ineligible`, note "number changed"). A delete of everything by an earlier owner of the new number no longer suppresses it. If the new number's age floor is lower, the person's lowest age follows and every app's member follows it.
5. On an OTP site the browser gets a new session on the new number. On a Cloud sign-in site the browser's session and Cloud identity end, and the member signs in through Cloud with the new number. Cloud-bound connector grants of the old number end; native grants move. The backend refreshes every network's member addresses at once (`deploy/backend/server.ts`).

Refused: a number on hold (`review`), a banned person or number (`review`; a new number would escape a ban by phone), the same number (`same_number`).

Audit: `platform.phone_changes` keeps one row per change: who asked (`member`), when it was asked and confirmed, and the keyed hashes of the old and the new number. It never keeps the old number. A change that was not confirmed is removed by the retention purge; delete everything removes the person's rows.

Known limits: another backend replica reads the new address at its next restart or join refresh (the service does not refresh member addresses on its tick; written up for the service owner). The `network.messages` row of a message ended by the change keeps its earlier status.

