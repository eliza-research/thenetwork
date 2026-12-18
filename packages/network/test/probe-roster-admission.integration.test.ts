import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { queuedProbeRosterAdmission } from "../service/probe-roster-admission.ts";

describe.skipIf(!pgAvailable)("queued probe roster admission hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;

  const app: AppId = "friends";
  const runtimeId = "friends:nyc";
  const memberA = "m_probe_adm_a";
  const memberB = "m_probe_adm_b";

  const scoped = <T>(run: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id', ${app}, true)`;
    return run(tx);
  });

  const makeRow = (overrides: Partial<QueueRow> = {}): QueueRow => ({
    id: "msg_probe_adm_1",
    app,
    memberId: memberA,
    line: "+12125550880",
    to: "+12125550881",
    kind: "proactive",
    text: "Up for climbing nearby this week?",
    mediaUrls: [],
    oppId: "opp_probe_adm_1",
    timeZone: "America/New_York",
    status: "pending",
    attempts: 0,
    createdAt: 1_763_320_000_000,
    inDoubt: false,
    personCap: false,
    newConversation: false,
    reengagement: false,
    quietHeld: false,
    ...overrides,
  });

  beforeAll(async () => {
    url = await migratedDb("probe_roster_admission_hardening");
    sql = new SQL(url);
    await scoped(async tx => {
      await tx`insert into network.members (app_id, id, name, account_status, opted_out)
        values (${app}, ${memberA}, 'Ari', 'active', false), (${app}, ${memberB}, 'Bren', 'active', false)`;
    });
  }, 120_000);

  afterAll(async () => {
    if (sql) await sql.close();
    if (url) await dropDb(url);
  }, 60_000);

  test("fails closed instead of crashing PostgreSQL 22023 when saved.state opps or members is non-array or contains scalar entries", async () => {
    const msgId = "msg_non_array_state";
    const oppId = "opp_non_array_state";
    await scoped(async tx => {
      await tx`insert into network.messages (app_id, id, member_id, direction, channel, body, status, type, opportunity_id, proactive, system, ts)
        values (${app}, ${msgId}, ${memberA}, 'outbound', 'imessage', 'Up for climbing?', 'queued', 'probe', ${oppId}, true, false, ${new Date(1_763_320_000_000)})`;
      await tx`insert into network.network_state (id, version, state)
        values (${runtimeId}, 1, ${{ opps: { corrupted: true }, members: null }}::jsonb)
        on conflict (id) do update set state = excluded.state`;
    });

    const row = makeRow({ id: msgId, oppId });
    const nonArrayResult = await scoped(tx => queuedProbeRosterAdmission(tx, row, runtimeId));
    expect(nonArrayResult).toEqual({ ok: false, reason: "probe_roster_changed" });

    await scoped(async tx => {
      await tx`update network.network_state set state = ${{
        opps: [123, { id: oppId, roster: 1, probeDelivery: { [memberA]: msgId } }],
        members: ["scalar-member", { id: memberA, awaiting: "not-an-object" }],
      }}::jsonb where app_id = ${app} and id = ${runtimeId}`;
    });

    const scalarSiblingResult = await scoped(tx => queuedProbeRosterAdmission(tx, row, runtimeId));
    expect(scalarSiblingResult).toEqual({ ok: true });
  });

  test("handles malformed opp.roster in sibling or target JSONB without PostgreSQL 22P02 or 22003", async () => {
    const msgId = "msg_roster_cast_guard";
    const oppId = "opp_roster_cast_guard";
    await scoped(async tx => {
      await tx`insert into network.messages (app_id, id, member_id, direction, channel, body, status, type, opportunity_id, proactive, system, ts)
        values (${app}, ${msgId}, ${memberA}, 'outbound', 'imessage', 'Up for tennis?', 'queued', 'probe', ${oppId}, true, false, ${new Date(1_763_320_000_000)})`;
      await tx`insert into network.network_state (id, version, state)
        values (${runtimeId}, 1, ${{
          opps: [
            { id: "opp_sibling_bad_roster", roster: "not-an-int", probeDelivery: {} },
            { id: oppId, roster: 0, probeDelivery: { [memberA]: "earlier-msg" } },
          ],
          members: [{ id: memberA, awaiting: null }],
        }}::jsonb)
        on conflict (id) do update set state = excluded.state`;
    });

    const row = makeRow({ id: msgId, oppId });
    expect(await scoped(tx => queuedProbeRosterAdmission(tx, row, runtimeId))).toEqual({ ok: true });

    await scoped(async tx => {
      await tx`update network.network_state set state = ${{
        opps: [{ id: oppId, roster: "corrupted-roster", probeDelivery: { [memberA]: msgId } }],
        members: [{ id: memberA, awaiting: { kind: "probe", oppId, probeReceiptId: msgId } }],
      }}::jsonb where app_id = ${app} and id = ${runtimeId}`;
    });
    expect(await scoped(tx => queuedProbeRosterAdmission(tx, row, runtimeId))).toEqual({ ok: false, reason: "probe_roster_changed" });
  });

  test("fails closed on orphaned outbound probe or scheduling messages removed from network_state while admitting non-probe messages", async () => {
    const orphanProbeId = "msg_orphan_probe";
    const revealMsgId = "msg_non_probe_reveal";
    const deletedOppId = "opp_deleted_from_state";
    await scoped(async tx => {
      await tx`insert into network.messages (app_id, id, member_id, direction, channel, body, status, type, opportunity_id, proactive, system, ts)
        values
          (${app}, ${orphanProbeId}, ${memberA}, 'outbound', 'imessage', 'Orphaned probe?', 'queued', 'probe', ${deletedOppId}, true, false, ${new Date(1_763_320_000_000)}),
          (${app}, ${revealMsgId}, ${memberA}, 'outbound', 'imessage', 'Intro reveal!', 'queued', 'reveal', ${deletedOppId}, false, false, ${new Date(1_763_320_000_000)})`;
      await tx`insert into network.network_state (id, version, state)
        values (${runtimeId}, 1, ${{ opps: [], members: [{ id: memberA }] }}::jsonb)
        on conflict (id) do update set state = excluded.state`;
    });

    const orphanCheck = await scoped(tx => queuedProbeRosterAdmission(tx, makeRow({ id: orphanProbeId, oppId: deletedOppId }), runtimeId));
    expect(orphanCheck).toEqual({ ok: false, reason: "probe_roster_changed" });

    const revealCheck = await scoped(tx => queuedProbeRosterAdmission(tx, makeRow({ id: revealMsgId, oppId: deletedOppId, kind: "transactional" }), runtimeId));
    expect(revealCheck).toEqual({ ok: true });
  });

  test("fails closed on NUL-byte or invalid tokens without PostgreSQL 22021", async () => {
    const nulMember = makeRow({ memberId: `${memberA}\u0000` });
    const nulOpp = makeRow({ oppId: "opp\u0000bad" });
    const nulRuntime = makeRow();

    await expect(scoped(tx => queuedProbeRosterAdmission(tx, nulMember, runtimeId))).resolves.toEqual({ ok: false, reason: "probe_roster_changed" });
    await expect(scoped(tx => queuedProbeRosterAdmission(tx, nulOpp, runtimeId))).resolves.toEqual({ ok: false, reason: "probe_roster_changed" });
    await expect(scoped(tx => queuedProbeRosterAdmission(tx, nulRuntime, `${runtimeId}\u0000`))).resolves.toEqual({ ok: false, reason: "probe_roster_changed" });
  });
});
