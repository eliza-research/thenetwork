import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { dropDb, emptyDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { PgMarketingStore } from "../src/store.ts";

interface CliRunOptions {
  readonly stdin?: string;
  readonly keepStdinOpen?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}

async function runMarketingCli(
  args: string[],
  opts: CliRunOptions = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "test",
    MARKETING_ENV: "dev",
    PLATFORM_ENV: "dev",
    NETWORK_DATABASE_URL: undefined,
    DATABASE_URL: undefined,
    MARKETING_GMAIL_ATTACHMENTS_ROOT: undefined,
    MARKETING_GMAIL_CDP_URL: undefined,
    ...opts.env,
  };
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/marketing/src/cli.ts", ...args],
    {
      env: cleanEnv,
      stdio: "pipe",
    },
  );
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const killTimer = setTimeout(() => {
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    child.stdin.on("error", () => {});
    if (!opts.keepStdinOpen) {
      if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin);
      } else {
        child.stdin.end();
      }
    }
    const [status, stdout, stderr] = await Promise.all([
      once(child, "close").then(([code]: unknown[]) => (typeof code === "number" ? code : null)),
      text(child.stdout),
      text(child.stderr),
    ]);
    if (opts.keepStdinOpen) {
      child.stdin.destroy();
    }
    return { status, stdout, stderr };
  } finally {
    clearTimeout(killTimer);
  }
}

describe("spec/marketingPolicy.md — marketing CLI gmail-send compliance, loopback CDP guard, Postgres seed isolation, and fail-closed flag validation", () => {
  test("gmail-send blocks non-commercial stdin override without --expected-email, enforces MARKETING_GMAIL_ATTACHMENTS_ROOT, caps/validates stdin JSON, and skips reading unclosed stdin when CLI flags are complete", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "ntwrk-cli-gmail-"));
    onTestFinished(() => rm(tmp, { recursive: true, force: true }));
    const attachmentFile = join(tmp, "deck.txt");
    await writeFile(attachmentFile, "NYC venue activation overview\n", "utf8");

    const baseEnv = {
      HOME: tmp,
      TMPDIR: tmp,
      PLATFORM_HASH_KEY: "cli-gmail-send-safety-key-0123456789",
      MARKETING_HASH_KEY: "cli-gmail-send-safety-key-0123456789",
    };

    const unconfirmedNonCommercial = await runMarketingCli(
      ["gmail-send", "--dry-run", "--json"],
      {
        env: baseEnv,
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Venue intro",
          text: "Quick note without commercial disclosure.",
          isCommercial: false,
        }),
      },
    );
    expect(unconfirmedNonCommercial.status).toBe(1);
    expect(unconfirmedNonCommercial.stderr).toContain("--expected-email");

    const nonBooleanCommercial = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: baseEnv,
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Venue intro",
          text: "Quick note.",
          isCommercial: "false",
        }),
      },
    );
    expect(nonBooleanCommercial.status).toBe(1);

    const unrootedAttachment = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: baseEnv,
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Venue deck",
          text: "Attached venue deck as requested.",
          attachments: [attachmentFile],
        }),
      },
    );
    expect(unrootedAttachment.status).toBe(1);
    const unrootedJson = JSON.parse(unrootedAttachment.stdout) as {
      ok: boolean;
      mode: string;
      reason: string;
    };
    expect(unrootedJson.ok).toBe(false);
    expect(unrootedJson.mode).toBe("blocked_policy");
    expect(unrootedJson.reason).toContain("MARKETING_GMAIL_ATTACHMENTS_ROOT");

    const badAttachmentsShape = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: { ...baseEnv, MARKETING_GMAIL_ATTACHMENTS_ROOT: tmp },
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Venue deck",
          text: "Attached venue deck as requested.",
          attachments: attachmentFile,
        }),
      },
    );
    expect(badAttachmentsShape.status).toBe(1);

    const arrayStdin = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: baseEnv,
        stdin: JSON.stringify(["not-an-object"]),
      },
    );
    expect(arrayStdin.status).toBe(1);

    const oversizedStdin = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: baseEnv,
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Oversized",
          text: "x".repeat(30_000),
        }),
      },
    );
    expect(oversizedStdin.status).toBe(1);

    const rootedConfirmed = await runMarketingCli(
      ["gmail-send", "--dry-run", "--expected-email", "--json"],
      {
        env: { ...baseEnv, MARKETING_GMAIL_ATTACHMENTS_ROOT: tmp },
        stdin: JSON.stringify({
          account: "sender@example.test",
          to: "reader@example.test",
          subject: "Venue deck",
          text: "Attached venue deck as requested.",
          isCommercial: false,
          attachments: [attachmentFile],
        }),
      },
    );
    expect(rootedConfirmed.status).toBe(0);
    expect(JSON.parse(rootedConfirmed.stdout)).toMatchObject({
      ok: true,
      mode: "dry_run",
      status: "dry_run",
    });

    const cliFlagsWithOpenPipe = await runMarketingCli(
      [
        "gmail-send",
        "--account",
        "sender@example.test",
        "--to",
        "reader@example.test",
        "--subject",
        "Walkthrough",
        "--text",
        "Confirmed for Thursday at 3pm.",
        "--expected-email",
        "--dry-run",
        "--json",
      ],
      {
        env: baseEnv,
        keepStdinOpen: true,
        timeoutMs: 8_000,
      },
    );
    expect(cliFlagsWithOpenPipe.status).toBe(0);
    expect(JSON.parse(cliFlagsWithOpenPipe.stdout)).toMatchObject({
      ok: true,
      mode: "dry_run",
    });
  }, 45_000);

  test("gmail-* CLI commands reject non-loopback or credentialed --cdp-url and MARKETING_GMAIL_CDP_URL endpoints fail-closed before dispatch", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "ntwrk-cli-cdp-"));
    onTestFinished(() => rm(tmp, { recursive: true, force: true }));
    const baseEnv = {
      HOME: tmp,
      TMPDIR: tmp,
      PLATFORM_HASH_KEY: "cli-cdp-loopback-guard-key-012345678",
      MARKETING_HASH_KEY: "cli-cdp-loopback-guard-key-012345678",
    };

    for (const badCdpUrl of [
      "",
      "https://evil.example.test:9222",
      "http://169.254.169.254:9222",
      "ws://evil.example.test:9222/devtools/browser/1",
      "http://user:secret@127.0.0.1:9222",
      "http://127.0.0.1:9222?leak=1",
      "http://127.0.0.1:9222#frag",
    ]) {
      const sendRes = await runMarketingCli(
        [
          "gmail-send",
          "--account",
          "sender@example.test",
          "--to",
          "reader@example.test",
          "--subject",
          "Hello",
          "--text",
          "Checking in.",
          "--expected-email",
          "--dry-run",
          "--cdp-url",
          badCdpUrl,
          "--json",
        ],
        { env: baseEnv },
      );
      expect(sendRes.status).toBe(1);
      expect(sendRes.stderr).toContain("--cdp-url");
    }

    for (const badEnvCdpUrl of [
      "https://evil.example.test:9222",
      "http://169.254.169.254:9222",
      "ws://evil.example.test:9222/devtools/browser/1",
      "http://user:secret@127.0.0.1:9222",
      "http://127.0.0.1:9222?leak=1",
    ]) {
      const envSendRes = await runMarketingCli(
        [
          "gmail-send",
          "--account",
          "sender@example.test",
          "--to",
          "reader@example.test",
          "--subject",
          "Hello",
          "--text",
          "Checking in.",
          "--expected-email",
          "--dry-run",
          "--json",
        ],
        { env: { ...baseEnv, MARKETING_GMAIL_CDP_URL: badEnvCdpUrl } },
      );
      expect(envSendRes.status).toBe(1);
      expect(envSendRes.stderr).toContain("MARKETING_GMAIL_CDP_URL");

      const envStatusRes = await runMarketingCli(
        ["gmail-status", "--json"],
        { env: { ...baseEnv, MARKETING_GMAIL_CDP_URL: badEnvCdpUrl } },
      );
      expect(envStatusRes.status).toBe(1);
      expect(envStatusRes.stderr).toContain("MARKETING_GMAIL_CDP_URL");
    }

    const loopbackEnvDryRun = await runMarketingCli(
      [
        "gmail-send",
        "--account",
        "sender@example.test",
        "--to",
        "reader@example.test",
        "--subject",
        "Hello",
        "--text",
        "Checking in.",
        "--expected-email",
        "--dry-run",
        "--json",
      ],
      { env: { ...baseEnv, MARKETING_GMAIL_CDP_URL: "http://127.0.0.1:9222" } },
    );
    expect(loopbackEnvDryRun.status).toBe(0);
    expect(JSON.parse(loopbackEnvDryRun.stdout)).toMatchObject({ ok: true, mode: "dry_run" });

    const blankEnvDryRun = await runMarketingCli(
      [
        "gmail-send",
        "--account",
        "sender@example.test",
        "--to",
        "reader@example.test",
        "--subject",
        "Hello",
        "--text",
        "Checking in.",
        "--expected-email",
        "--dry-run",
        "--json",
      ],
      { env: { ...baseEnv, MARKETING_GMAIL_CDP_URL: "   " } },
    );
    expect(blankEnvDryRun.status).toBe(0);
    expect(JSON.parse(blankEnvDryRun.stdout)).toMatchObject({ ok: true, mode: "dry_run" });

    const loopbackDryRun = await runMarketingCli(
      [
        "gmail-send",
        "--account",
        "sender@example.test",
        "--to",
        "reader@example.test",
        "--subject",
        "Hello",
        "--text",
        "Checking in.",
        "--expected-email",
        "--dry-run",
        "--cdp-url",
        "http://127.0.0.1:9222",
        "--json",
      ],
      { env: baseEnv },
    );
    expect(loopbackDryRun.status).toBe(0);
    expect(JSON.parse(loopbackDryRun.stdout)).toMatchObject({ ok: true, mode: "dry_run" });
  }, 45_000);

  test("unknown CLI commands never migrate Postgres and slop-cash-preview / tick never auto-seed an empty Postgres database", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    if (!pgAvailable) {
      const unknownMem = await runMarketingCli(["nonexistent-command"]);
      expect(unknownMem.status).toBe(1);
      expect(unknownMem.stderr).toContain("Unknown command: nonexistent-command");
      return;
    }

    const untouchedDbUrl = await emptyDb("cli_unknown_no_migrate");
    onTestFinished(() => dropDb(untouchedDbUrl));

    const unknownRes = await runMarketingCli(["nonexistent-command", "--db", untouchedDbUrl]);
    expect(unknownRes.status).toBe(1);
    expect(unknownRes.stderr).toContain("Unknown command: nonexistent-command");

    const rawSql = new SQL({ url: untouchedDbUrl, max: 1, idleTimeout: 5 });
    onTestFinished(() => rawSql.close());
    const tables = await rawSql<{ schemaname: string; tablename: string }[]>`
      select schemaname, tablename from pg_tables where schemaname not in ('pg_catalog', 'information_schema')
    `;
    expect(tables).toEqual([]);

    const migratedUrl = await migratedDb("cli_no_silent_pg_seed");
    onTestFinished(() => dropDb(migratedUrl));

    const previewRes = await runMarketingCli(["slop-cash-preview", "--db", migratedUrl]);
    expect(previewRes.status).toBe(1);
    expect(previewRes.stderr).toContain("No tasks available to preview");

    const tickRes = await runMarketingCli(["tick", "--db", migratedUrl]);
    expect(tickRes.status).toBe(1);
    expect(tickRes.stderr).toContain("No active campaign found");

    const clock = new SimClock(Date.parse("2026-12-13T21:00:00.000Z"));
    const verifyStore = new PgMarketingStore(migratedUrl, {
      clock,
      hashKey: "cli-pg-isolation-verify-key-01234567",
    });
    onTestFinished(() => verifyStore.close());
    expect(await verifyStore.listCampaigns()).toEqual([]);
    expect(await verifyStore.listTasks()).toEqual([]);
    expect(await verifyStore.listVipProspects()).toEqual([]);
    expect(await verifyStore.listBdDeals()).toEqual([]);

    const memoryPreview = await runMarketingCli(["slop-cash-preview"]);
    expect(memoryPreview.status).toBe(0);
    expect(JSON.parse(memoryPreview.stdout)).toMatchObject({ mode: "memory" });
  }, 60_000);

  test("CLI fails closed on invalid numeric, calendar-day, port, and hiring-role flags while treating blank MARKETING_PORT env as unset", async () => {
    for (const badArgs of [
      ["llm-usage", "--limit", "abc", "--json"],
      ["llm-usage", "--limit", "0", "--json"],
      ["llm-usage", "--day", "not-a-date", "--json"],
      ["sim", "--quick", "--days", "-5", "--json"],
      ["sim", "--quick", "--seed", "not-an-int", "--json"],
      ["discover", "--limit", "-3"],
      ["hire-batch", "--budget", "-500"],
      ["hire-batch", "--budget", "abc"],
      ["hire-batch", "--role", "unknown_role"],
      ["apollo-search", "--limit", "0"],
      ["intake-audit", "--limit", "NaN"],
      ["gmail-poll", "--limit", "abc"],
      ["serve", "--port", ""],
      ["serve", "--port", "70000"],
      ["serve", "--port", "-1"],
    ]) {
      const res = await runMarketingCli(badArgs);
      expect(res.status).toBe(1);
    }

    for (const badEnvPort of ["abc", "70000", "-1"]) {
      const badPortRes = await runMarketingCli(["serve"], { env: { MARKETING_PORT: badEnvPort } });
      expect(badPortRes.status).toBe(1);
      expect(badPortRes.stderr).toContain("--port");
    }

    for (const blankEnvPort of ["", "   "]) {
      const blankPortRes = await runMarketingCli(["serve", "--city", "__blank_port_probe__"], {
        env: { MARKETING_PORT: blankEnvPort },
      });
      expect(blankPortRes.stderr).not.toContain("--port");
      expect(blankPortRes.stderr).toContain("__blank_port_probe__");
    }

    const validHire = await runMarketingCli([
      "hire-batch",
      "--role",
      "street_fliering",
      "--city",
      "nyc",
      "--budget",
      "25000",
    ]);
    expect(validHire.status).toBe(0);
    expect(JSON.parse(validHire.stdout)).toMatchObject({
      mode: "memory",
      packet: { role: "street_fliering", city: "nyc", budgetCents: 25_000 },
    });
  }, 60_000);
});
