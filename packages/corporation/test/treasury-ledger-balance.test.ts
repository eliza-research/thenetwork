import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { migrate } from "../../db/migrate.ts";
import { pgAvailable } from "../../platform/test/pg.ts";
import {
  AutonomousCorporation,
  createMemoryCorpRepository,
  createPgCorpRepository,
  TreasuryEngine,
  type AutonomousDayInput,
  type CorpRepository,
  type TreasuryLedgerRow,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

// Three metered days: profit, loss within cash, and a day with a member payout after metering.
const DAYS: AutonomousDayInput[] = [
  { city: "nyc", activeMau: 100, baseRevenueCents: 10_000, infraCostCents: 4_000 },
  { city: "nyc", activeMau: 100, baseRevenueCents: 1_000, infraCostCents: 3_000 },
  {
    city: "nyc",
    activeMau: 100,
    baseRevenueCents: 5_000,
    infraCostCents: 2_500,
    treasuryPayouts: [
      {
        recipientId: "adult_payee_1",
        recipientAge: 31,
        ageEvidence: { personId: "adult_payee_1", birthDate: "1995-03-02" },
        amountCents: 1_500,
        rail: "ACH",
        isUsResident: true,
        isOssContractor: false,
        explicitOptIn: false,
      },
    ],
  },
];

const ROW_ORDER: Record<string, number> = { revenue: 0, cost_debit: 1, member_distribution: 2 };

/** Each row's balance must equal the previous row's balance plus the row's signed amount. */
function expectRunningBalance(rows: readonly TreasuryLedgerRow[], finalCashCents: number): void {
  const ordered = [...rows].sort(
    (a, b) => a.createdAtMs - b.createdAtMs || (ROW_ORDER[a.entryType] ?? 9) - (ROW_ORDER[b.entryType] ?? 9),
  );
  let balance = 0;
  const seen = ordered.map((row) => {
    balance += row.amountCents;
    return { id: row.id, amountCents: row.amountCents, balanceAfterCents: row.balanceAfterCents, expected: balance };
  });
  expect(seen.map((r) => r.balanceAfterCents)).toEqual(seen.map((r) => r.expected));
  expect(balance).toBe(finalCashCents);
}

async function runDays(repository: CorpRepository): Promise<number> {
  const corp = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "ledger-balance", repository });
  const cycle = await corp.runAutonomousCycle({ cycleId: "ledger_balance", days: DAYS });
  expect(cycle.days.map((d) => d.treasuryPayoutsCents)).toEqual([0, 0, 1_500]);
  return cycle.treasuryCashCents;
}

describe("treasury ledger running balance", () => {
  it("TreasuryEngine books a metered revenue row at cash + revenue, before the cost leg", () => {
    const treasury = new TreasuryEngine({ clock: new SimClock(START_MS) });
    expect(treasury.meterCashflow(10_000, 4_000, 100).ok).toBe(true);
    expect(treasury.meterCashflow(1_000, 3_000, 100).ok).toBe(true);
    expect(treasury.spend(500, "OperatingSpend", "Venue deposit").ok).toBe(true);

    const entries = treasury.getLedgerEntries();
    expect(entries.map((e) => [e.memo, e.balanceAfterCents])).toEqual([
      ["Metered operating revenue", 10_000],
      ["Metered infra COGS", 6_000],
      ["Metered operating revenue", 7_000],
      ["Metered infra COGS", 4_000],
      ["Venue deposit", 3_500],
    ]);
    expect(treasury.getState().cashCents).toBe(3_500);
  });

  it("runAutonomousDay persists revenue, cost and payout rows whose balances add up (memory repository)", async () => {
    const repo = createMemoryCorpRepository();
    const finalCash = await runDays(repo);
    const rows = await repo.listTreasuryLedger();
    expect(rows.map((r) => r.entryType).sort()).toEqual([
      "cost_debit",
      "cost_debit",
      "cost_debit",
      "member_distribution",
      "revenue",
      "revenue",
      "revenue",
    ]);
    expectRunningBalance(rows, finalCash);
  });
});

const USER = process.env.USER?.trim() || "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/postgres`;

async function execAdmin(query: string): Promise<void> {
  const admin = new SQL({ url: ADMIN_URL, max: 1, idleTimeout: 5 });
  try {
    await admin.unsafe(query);
  } finally {
    await admin.close();
  }
}

describe.skipIf(!pgAvailable)("treasury ledger running balance on PostgreSQL", () => {
  const dbName = `corp_ledger_balance_${process.pid}`;
  const dbUrl = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/${dbName}`;
  let sql: SQL;

  beforeAll(async () => {
    if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY !== "1") await devPgUp();
    await execAdmin(`drop database if exists ${dbName} with (force)`);
    await execAdmin(`create database ${dbName}`);
    await migrate(dbUrl, { lockTimeout: "15s" });
    sql = new SQL({ url: dbUrl, max: 4, idleTimeout: 10 });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    await execAdmin(`drop database if exists ${dbName} with (force)`);
  }, 60_000);

  it("corp.treasury_ledger rows written by runAutonomousDay add up, and older rows stay as stored", async () => {
    const repo = createPgCorpRepository(sql);
    // A day booked before this fix: the revenue row carried the post-cost balance.
    const legacy: TreasuryLedgerRow = {
      id: "legacy_led_rev",
      city: "sf",
      appId: "shared",
      entryType: "revenue",
      amountCents: 2_000,
      balanceAfterCents: 1_200,
      currency: "USD",
      idempotencyKey: "legacy_day_rev",
      referenceId: "legacy_day",
      metadata: {},
      createdAtMs: START_MS - 86_400_000,
    };
    await repo.insertTreasuryLedger(legacy);

    const finalCash = await runDays(repo);
    const rows = await repo.listTreasuryLedger("nyc");
    expect(rows).toHaveLength(7);
    expectRunningBalance(rows, finalCash);

    const snapshot = await repo.snapshot();
    await repo.restore(snapshot);
    expect(await repo.listTreasuryLedger("sf")).toEqual([legacy]);
    expectRunningBalance(await repo.listTreasuryLedger("nyc"), finalCash);
  });
});
