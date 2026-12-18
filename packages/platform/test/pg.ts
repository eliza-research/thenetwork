import type { SQL } from "../../core/src/runtime/postgres.ts";
export { dropDb, emptyDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

/** The columns still used to suppress contact and erase personal data in pre-retirement databases. */
export async function createLegacyContacts(sql: SQL) {
  await sql`create schema if not exists marketing`;
  await sql`create table marketing.humans (
    id text, contact_key text primary key, display_name text, role text, source_channel text, city text,
    email text, contact_email text, phone_hash text, handle text, metadata jsonb, profile_url text,
    payout_account_ref text, platform_phone_hash text, stopped boolean not null default false,
    banned boolean not null default false, stop_reason text, stopped_at timestamptz, updated_at timestamptz
  )`;
}
