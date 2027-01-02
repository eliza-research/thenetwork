// The cross-app person view (platform plan 5, 2.4 rule 5): one person's memberships, per-app states,
// holds and person-to-person blocks. Only cross_app_safety@* and admin@* reach it (server.ts). It
// reads the platform schema through a read-only login: OBSERVATORY_PLATFORM_DATABASE_URL (grant it
// network_observatory_cross_app, migration 0005), else the real-mode database URL (local use). It
// never reads a phone number, a name or a message text. Each app's panel is read only after the
// server has written the audit row for it. A private app (love, love; PRD 40.3) is left out of the
// summary: no membership row, its holds show only as "restricted" and its blocks without the app.
// Its panel opens like any other, with a typed reason (that answer says whether there is a membership).
import { SQL } from "@thenetwork/core/runtime/postgres";
import { APP_IDS, isAppId, isPrivateApp, PRIVATE_APPS, type AppId } from "./apps.ts";
import type { PersonAppPanel, PersonSummary } from "./types.ts";

const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : undefined);
const json = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type TrustLevel = PersonAppPanel["trust"];
const TRUST_RANK: Record<TrustLevel, number> = { ok: 0, watch: 1, hold: 2 };
const isTrustLevel = (v: unknown): v is TrustLevel => v === "ok" || v === "watch" || v === "hold";

export const peopleUrl = (env: Record<string, string | undefined> = process.env) =>
  env.OBSERVATORY_PLATFORM_DATABASE_URL ?? env.NETWORK_DATABASE_URL ?? env.DATABASE_URL;

export class PeopleView {
  private sql: SQL;
  constructor(url: string) {
    this.sql = new SQL({ url, max: 2, idleTimeout: 30, connection: { default_transaction_read_only: "on", application_name: "network-observatory-cross-app", statement_timeout: "10000" } });
  }

  /** The person behind a member of one app (undefined: no person linked yet). */
  async personOf(app: AppId, memberId: string): Promise<string | undefined> {
    const rows = await this.sql`select person_id from platform.memberships where app_id = ${app} and member_id = ${memberId}
      union all select person_id from network.members where app_id = ${app} and id = ${memberId} and person_id is not null limit 1`;
    return (rows as { person_id: string }[])[0]?.person_id;
  }

  /** The newest console row of every app's Network state: member id -> trust level, and the cases. */
  private async states(): Promise<Map<AppId, { trust: Map<string, TrustLevel>; cases: any[] }>> {
    const out = new Map<AppId, { trust: Map<string, TrustLevel>; cases: Map<string, any> }>();
    // This migrated view is also available to the local development login. A read failure must
    // reach the route's error handler, never look like an empty set of holds and cases.
    const rows = await this.sql`select app, trust, cases from network.network_state_console_cross_app`;
    for (const r of rows as any[]) {
      if (!isAppId(r.app)) continue;
      const cur = out.get(r.app) ?? { trust: new Map<string, TrustLevel>(), cases: new Map<string, any>() };
      const trustEntries = json<unknown>(r.trust);
      if (Array.isArray(trustEntries)) {
        for (const t of trustEntries) {
          if (!t || typeof t !== "object") continue;
          const id = (t as { id?: unknown }).id;
          const level = (t as { level?: unknown }).level;
          if (typeof id !== "string" || !id || !isTrustLevel(level)) continue;
          const prev = cur.trust.get(id);
          if (prev === undefined || TRUST_RANK[level] > TRUST_RANK[prev]) cur.trust.set(id, level);
        }
      }
      const caseEntries = json<unknown>(r.cases);
      if (Array.isArray(caseEntries)) {
        for (const c of caseEntries) {
          if (!c || typeof c !== "object") continue;
          const id = (c as { id?: unknown }).id;
          const memberId = (c as { memberId?: unknown }).memberId;
          if (typeof id !== "string" || !id || typeof memberId !== "string" || !memberId) continue;
          const key = `${memberId}\0${id}`;
          const prev = cur.cases.get(key);
          if (!prev || (prev.status === "closed" && c.status !== "closed")
              || ((prev.status === "closed") === (c.status === "closed") && (Number(c.opened) || 0) > (Number(prev.opened) || 0))) {
            cur.cases.set(key, c);
          }
        }
      }
      out.set(r.app, cur);
    }
    return new Map([...out.entries()].map(([app, v]) => [app, { trust: v.trust, cases: [...v.cases.values()] }]));
  }

  async summary(personId: string): Promise<PersonSummary | undefined> {
    if (!UUID.test(personId)) return undefined;
    const [people, memberships, made, received, states] = await Promise.all([
      this.sql`select p.id, a.age as lowest_age, p.created_at, p.deleted_at from platform.people p
        join platform.observatory_person_ages a on a.person_id = p.id where p.id = ${personId}`,
      this.sql`select app_id, member_id, state, review, joined_at, left_at from platform.memberships where person_id = ${personId} order by app_id`,
      this.sql`select to_person, origin_app, at from platform.person_blocks where from_person = ${personId} order by at`,
      this.sql`select from_person, origin_app, at from platform.person_blocks where to_person = ${personId} order by at`,
      this.states(),
    ]);
    const p = (people as any[])[0];
    if (!p) return undefined;
    const ms_ = (memberships as any[]).filter(m => isAppId(m.app_id)).sort((a, b) => APP_IDS.indexOf(a.app_id) - APP_IDS.indexOf(b.app_id));
    const holds: PersonSummary["holds"] = [];
    const restricted = () => { if (!holds.some(h => h.app === "*")) holds.push({ app: "*", level: "restricted" }); };
    const list = ms_.flatMap(m => {
      const hold = states.get(m.app_id)?.trust.get(m.member_id) === "hold";
      // A private app: no row; a hold, restriction, or recycled-number review there shows as "restricted" on an app not named.
      if (isPrivateApp(m.app_id)) { if (hold || m.state === "restricted" || m.review === "recycled_number") restricted(); return []; }
      if (hold) holds.push({ app: m.app_id, level: "hold" });
      if (m.state === "restricted") holds.push({ app: m.app_id, level: "restricted" });
      if (m.review === "recycled_number") holds.push({ app: m.app_id, level: "recycled_number" });
      return [{ app: m.app_id as string, state: m.state as string, joinedAt: ms(m.joined_at), leftAt: ms(m.left_at), ...(m.review ? { review: m.review } : {}), hold }];
    });
    const origin = (a: string) => (isPrivateApp(a) ? "*" : a);
    return {
      personId: p.id, lowestAge: p.lowest_age ?? null, createdAt: ms(p.created_at) ?? 0, ...(p.deleted_at ? { deletedAt: ms(p.deleted_at) } : {}),
      memberships: list, holds,
      blocks: {
        made: (made as any[]).map(b => ({ person: b.to_person, originApp: origin(b.origin_app), at: ms(b.at) ?? 0 })),
        received: (received as any[]).map(b => ({ person: b.from_person, originApp: origin(b.origin_app), at: ms(b.at) ?? 0 })),
      },
      privateApps: [...PRIVATE_APPS].filter(isAppId),
    };
  }

  /** One app's panel: the member's state, trust, counts and cases. Call only after the audit row is written. */
  async panel(personId: string, app: AppId): Promise<PersonAppPanel | undefined> {
    if (!UUID.test(personId)) return undefined;
    const m = (await this.sql`select member_id, state, joined_at from platform.memberships where person_id = ${personId} and app_id = ${app}`)[0] as any;
    if (!m) return undefined;
    const id = m.member_id as string;
    const [msgs, opps, states] = await Promise.all([
      this.sql`select count(*) filter (where direction = 'inbound')::int as n_in, count(*) filter (where direction = 'outbound')::int as n_out, max(ts) as last
        from network.messages where app_id = ${app} and member_id = ${id} and not system`,
      this.sql`select count(distinct opportunity_id)::int as n from network.participations where app_id = ${app} and member_id = ${id} and role = 'participant'`,
      this.states(),
    ]);
    const st = states.get(app);
    const g = (msgs as any[])[0] ?? {};
    return {
      personId, app, memberId: id, state: m.state, joinedAt: ms(m.joined_at),
      trust: (st?.trust.get(id) as PersonAppPanel["trust"]) ?? "ok",
      messages: { in: g.n_in ?? 0, out: g.n_out ?? 0, last: ms(g.last) },
      opportunities: (opps as any[])[0]?.n ?? 0,
      cases: (st?.cases ?? []).filter(c => c.memberId === id).map(c => ({ id: String(c.id), level: String(c.level), status: String(c.status), opened: Number(c.opened) || 0 })),
    };
  }

  async close() { await this.sql.close(); }
}
