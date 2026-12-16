import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  refreshManifestHashes,
  REPO_ROOT,
  runThenetworkEmulateCli,
  VerifiedHashDriftError,
} from "../../../scripts/vibestack-emulate.ts";
import {
  computeContractHash,
  DEFAULT_MANIFEST_PATH,
  loadManifest,
  resolveManifestStatus,
  type EmulatorEntry,
} from "../../../tools/vibestack/vibestack/emulate/registry.ts";
import { handleCfAccessRequest } from "../src/services/cf-access.ts";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const VERIFIED_AT = "2026-12-01T00:00:00.000Z";

function entry(root: string, service: string, status: EmulatorEntry["status"]): Record<string, unknown> {
  const files = [`src/${service}.ts`];
  return {
    service,
    kind: "http",
    provider: "vibestack-custom",
    baseUrlEnv: `${service.toUpperCase()}_BASE_URL`,
    files,
    status,
    contractHash: computeContractHash(root, files),
    ...(status === "verified"
      ? { verifiedAt: VERIFIED_AT, verifiedEndpoints: [`GET /${service}`], capturesDir: `emulators/captures/${service}` }
      : {}),
  };
}

describe("refreshManifestHashes verified-entry guard", () => {
  let root: string;
  const manifestFile = () => path.join(root, DEFAULT_MANIFEST_PATH);
  const readRaw = () => readFileSync(manifestFile(), "utf8");
  const find = (service: string) => loadManifest(root).entries.find((e) => e.service === service)!;
  const touch = (service: string, body: string) => writeFileSync(path.join(root, "src", `${service}.ts`), body);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "manifest-guard-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "emulators"), { recursive: true });
    for (const service of ["alpha", "beta", "gamma"]) touch(service, `export const ${service} = 1;\n`);
    writeFileSync(
      manifestFile(),
      `${JSON.stringify(
        {
          version: 1,
          entries: [entry(root, "alpha", "verified"), entry(root, "beta", "verified"), entry(root, "gamma", "unverified")],
        },
        null,
        2,
      )}\n`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("is a no-op report when nothing changed", () => {
    const result = refreshManifestHashes(root);
    expect(result).toEqual({ total: 3, changed: [], verifiedChanged: [], downgraded: [] });
    expect(find("alpha").status).toBe("verified");
    expect(find("alpha").verifiedAt).toBe(VERIFIED_AT);
  });

  it("restamps unverified entries without any flag", () => {
    const before = find("gamma").contractHash;
    touch("gamma", "export const gamma = 2;\n");
    const result = refreshManifestHashes(root);
    expect(result.changed).toEqual(["gamma"]);
    expect(result.verifiedChanged).toEqual([]);
    expect(find("gamma").contractHash).not.toBe(before);
    expect(find("gamma").contractHash).toBe(computeContractHash(root, ["src/gamma.ts"]));
    expect(find("gamma").status).toBe("unverified");
  });

  it("refuses by default when a verified entry drifted, listing every affected service and writing nothing", () => {
    touch("alpha", "export const alpha = 2;\n");
    touch("beta", "export const beta = 2;\n");
    touch("gamma", "export const gamma = 2;\n");
    const before = readRaw();

    let thrown: unknown;
    try {
      refreshManifestHashes(root);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(VerifiedHashDriftError);
    expect((thrown as VerifiedHashDriftError).services).toEqual(["alpha", "beta"]);
    expect((thrown as VerifiedHashDriftError).message).toContain("alpha, beta");
    expect((thrown as VerifiedHashDriftError).message).toContain("--downgrade-verified");
    expect((thrown as VerifiedHashDriftError).message).toContain("--allow-verified");

    // Atomic refusal: not even the unverified entry was restamped.
    expect(readRaw()).toBe(before);
    // The drift stays visible as `stale` instead of being papered over.
    expect(resolveManifestStatus(root, loadManifest(root)).summary).toMatchObject({ verified: 0, stale: 2 });
  });

  it("downgrade policy restamps, marks unverified, and clears verification evidence only on drifted entries", () => {
    touch("alpha", "export const alpha = 2;\n");
    const result = refreshManifestHashes(root, DEFAULT_MANIFEST_PATH, { verified: "downgrade" });
    expect(result).toEqual({ total: 3, changed: ["alpha"], verifiedChanged: ["alpha"], downgraded: ["alpha"] });

    const alpha = find("alpha");
    expect(alpha.status).toBe("unverified");
    expect(alpha.verifiedAt).toBeUndefined();
    expect(alpha.verifiedEndpoints).toBeUndefined();
    expect(alpha.contractHash).toBe(computeContractHash(root, ["src/alpha.ts"]));
    expect(alpha.capturesDir).toBe("emulators/captures/alpha");
    expect(JSON.parse(readRaw()).entries[0]).not.toHaveProperty("verifiedAt");

    // Untouched verified entry keeps its stamp.
    const beta = find("beta");
    expect(beta.status).toBe("verified");
    expect(beta.verifiedAt).toBe(VERIFIED_AT);
    expect(beta.verifiedEndpoints).toEqual(["GET /beta"]);
    expect(resolveManifestStatus(root, loadManifest(root)).summary).toMatchObject({ verified: 1, unverified: 2, stale: 0 });
  });

  it("allow policy is the only way to keep verified status across a hash change", () => {
    touch("alpha", "export const alpha = 2;\n");
    const result = refreshManifestHashes(root, DEFAULT_MANIFEST_PATH, { verified: "allow" });
    expect(result).toEqual({ total: 3, changed: ["alpha"], verifiedChanged: ["alpha"], downgraded: [] });
    const alpha = find("alpha");
    expect(alpha.status).toBe("verified");
    expect(alpha.verifiedAt).toBe(VERIFIED_AT);
    expect(alpha.contractHash).toBe(computeContractHash(root, ["src/alpha.ts"]));
  });

  it("treats a missing tracked file on a verified entry as drift", () => {
    rmSync(path.join(root, "src", "beta.ts"));
    expect(() => refreshManifestHashes(root)).toThrow(VerifiedHashDriftError);
    expect(find("beta").status).toBe("verified");
  });

  it("rejects unknown verified policy values before writing to disk", () => {
    touch("alpha", "export const alpha = 2;\n");
    const before = readRaw();
    expect(() =>
      refreshManifestHashes(root, DEFAULT_MANIFEST_PATH, {
        verified: "deny" as unknown as "refuse",
      }),
    ).toThrow(/invalid verified refresh policy/i);
    expect(readRaw()).toBe(before);
  });

  it("rejects explicit null verified policy even when only unverified entries drifted", () => {
    touch("gamma", "export const gamma = 2;\n");
    const before = readRaw();
    expect(() =>
      refreshManifestHashes(root, DEFAULT_MANIFEST_PATH, {
        verified: null as unknown as "refuse",
      }),
    ).toThrow(/invalid verified refresh policy/i);
    expect(readRaw()).toBe(before);
  });

  describe("refresh-hashes CLI", () => {
    async function cli(args: string[]): Promise<{ code: number; stdout: string[]; stderr: string[] }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runThenetworkEmulateCli(["refresh-hashes", ...args], root, {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });
      return { code, stdout, stderr };
    }

    it("exits 1 and names the drifted verified entries by default", async () => {
      touch("alpha", "export const alpha = 2;\n");
      const before = readRaw();
      const res = await cli([]);
      expect(res.code).toBe(1);
      expect(res.stdout).toEqual([]);
      expect(res.stderr.join("\n")).toContain("alpha");
      expect(res.stderr.join("\n")).toContain("refusing to restamp");
      expect(readRaw()).toBe(before);

      const json = await cli(["--json"]);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.stdout.join("\n"))).toMatchObject({ ok: false });
      expect(readRaw()).toBe(before);
    });

    it("--downgrade-verified exits 0 and reports the downgrade", async () => {
      touch("alpha", "export const alpha = 2;\n");
      const res = await cli(["--downgrade-verified", "--json"]);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout.join("\n"))).toMatchObject({
        ok: true,
        updated: 3,
        changed: ["alpha"],
        verifiedChanged: ["alpha"],
        downgraded: ["alpha"],
        summary: { verified: 1, unverified: 2, stale: 0 },
      });
      expect(find("alpha").status).toBe("unverified");
    });

    it("--allow-verified exits 0, keeps status, and warns in human output", async () => {
      touch("alpha", "export const alpha = 2;\n");
      const res = await cli(["--allow-verified"]);
      expect(res.code).toBe(0);
      expect(res.stdout.join("\n")).toContain("kept verified status without re-verification");
      expect(res.stdout.join("\n")).toContain("alpha");
      expect(find("alpha").status).toBe("verified");
    });

    it("rejects --allow-verified combined with --downgrade-verified without writing", async () => {
      touch("alpha", "export const alpha = 2;\n");
      const before = readRaw();
      const res = await cli(["--allow-verified", "--downgrade-verified"]);
      expect(res.code).toBe(1);
      expect(res.stderr.join("\n")).toContain("mutually exclusive");
      expect(readRaw()).toBe(before);
    });

    it("rejects unknown, duplicate, and value-less options without writing", async () => {
      const before = readRaw();
      const cases: Array<[string[], RegExp]> = [
        [["--allow-verifed"], /unknown argument: --allow-verifed/],
        [["extra"], /unknown argument: extra/],
        [["--json=true"], /unknown argument: --json=true/],
        [["--manifest"], /--manifest requires a value/],
        [["--manifest", "--json"], /--manifest requires a value/],
        [["--manifest="], /--manifest requires a value/],
        [["--manifest", "a.json", "--manifest", "b.json"], /duplicate option: --manifest/],
        [["--json", "--json"], /duplicate option: --json/],
        [["--allow-verified", "--allow-verified"], /duplicate option: --allow-verified/],
      ];
      for (const [args, pattern] of cases) {
        const res = await cli(args);
        expect(res.code).toBe(1);
        expect([...res.stdout, ...res.stderr].join("\n")).toMatch(pattern);
        expect(readRaw()).toBe(before);
      }
    });

    it("rejects an unknown audit option instead of auditing the default manifest", async () => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runThenetworkEmulateCli(["audit", "--manifes", "x.json"], root, {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });
      expect(code).toBe(1);
      expect(stderr.join("\n")).toMatch(/unknown argument: --manifes/);
    });

    it("documents both flags in help", async () => {
      const stdout: string[] = [];
      const code = await runThenetworkEmulateCli(["--help"], root, { stdout: (line) => stdout.push(line) });
      expect(code).toBe(0);
      expect(stdout.join("\n")).toContain("--downgrade-verified");
      expect(stdout.join("\n")).toContain("--allow-verified");
    });
  });
});

describe("committed emulators/manifest.json verification integrity", () => {
  it("has no stale entries, so a default refresh-hashes would not be refused", () => {
    const status = resolveManifestStatus(REPO_ROOT, loadManifest(REPO_ROOT));
    const stale = status.entries.filter((e) => e.effectiveStatus === "stale").map((e) => `${e.service}: ${e.reason}`);
    expect(stale).toEqual([]);
  });

  it("tracks cf-access only through its canonical owner files", () => {
    const cfAccess = loadManifest(REPO_ROOT).entries.find((e) => e.service === "cf-access")!;
    expect(cfAccess.files).toEqual([
      "packages/mock-services/src/services/cf-access.ts",
      "test/twins/services/cf-access.ts",
    ]);
  });
});

describe("/_mock/cf-access/* has one canonical owner", () => {
  let mock: MockServicesServer;
  const post = (route: string, body: unknown) =>
    fetch(`${mock.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 7 });
  });

  afterAll(async () => {
    await mock?.stop(true);
  });

  it("ops.ts no longer defines any cf-access keyring, minting, or control routes", () => {
    const opsSource = readFileSync(path.join(REPO_ROOT, "packages/mock-services/src/services/ops.ts"), "utf8");
    expect(opsSource).not.toMatch(/cf-access|CfAccess/);
    const cfSource = readFileSync(path.join(REPO_ROOT, "packages/mock-services/src/services/cf-access.ts"), "utf8");
    for (const route of ["config", "rotate", "mint"]) {
      expect(cfSource.split(`"/_mock/cf-access/${route}"`).length - 1, route).toBe(1);
    }
  });

  it("config, rotate, and mint share one keyring that the public JWKS endpoint serves", async () => {
    const cfg = await post("/_mock/cf-access/config", { team: "dedupe-team", aud: "dedupe-aud" });
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toMatchObject({
      ok: true,
      team: "dedupe-team",
      domain: "dedupe-team.cloudflareaccess.com",
      issuer: "https://dedupe-team.cloudflareaccess.com",
      aud: "dedupe-aud",
    });

    const rot = await post("/_mock/cf-access/rotate", { keepPrevious: true });
    expect(rot.status).toBe(200);
    const rotated = (await rot.json()) as { ok: boolean; kid: string; activeKid: string; kids: string[]; keyCount: number };
    // `activeKid`/`kids` summary fields only exist on the canonical cf-access.ts handler.
    expect(rotated.ok).toBe(true);
    expect(rotated.activeKid).toBe(rotated.kid);
    expect(rotated.kids).toContain(rotated.kid);
    expect(rotated.keyCount).toBe(rotated.kids.length);

    const mint = await post("/_mock/cf-access/mint", { email: "staff@example.com" });
    expect(mint.status).toBe(200);
    const minted = (await mint.json()) as { ok: boolean; token: string; kid: string };
    expect(minted.kid).toBe(rotated.kid);
    const claims = JSON.parse(Buffer.from(minted.token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(claims.iss).toBe("https://dedupe-team.cloudflareaccess.com");
    expect(claims.email).toBe("staff@example.com");

    const jwksRes = await fetch(`${mock.url}/cf-access/cdn-cgi/access/certs`);
    const jwks = (await jwksRes.json()) as { keys: Array<{ kid: string }>; public_cert: { kid: string } };
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual([...rotated.kids].sort());
    expect(jwks.public_cert.kid).toBe(rotated.kid);

    // The canonical handler honors `exp` (seconds); the removed ops.ts duplicate silently ignored it.
    const expiring = await post("/_mock/cf-access/mint", { email: "staff@example.com", exp: 1234567890 });
    const expToken = ((await expiring.json()) as { token: string }).token;
    expect((JSON.parse(Buffer.from(expToken.split(".")[1]!, "base64url").toString("utf8")) as { exp: number }).exp).toBe(1234567890);
  });

  it("rejects invalid mint input and unknown control routes", async () => {
    const bad = await post("/_mock/cf-access/mint", { email: "not-an-email" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: "valid email is required" });

    const unknown = await post("/_mock/cf-access/nope", {});
    expect(unknown.status).toBe(404);
    const wrongMethod = await fetch(`${mock.url}/_mock/cf-access/mint`);
    expect(wrongMethod.status).toBe(404);
  });

  it("the public /cf-access/* handler does not answer control-plane paths", async () => {
    const state = mock.registry.session("default");
    const ctx = { state, registry: mock.registry, baseUrl: mock.url } as unknown as Parameters<typeof handleCfAccessRequest>[0];
    for (const route of ["config", "rotate", "mint"]) {
      const url = new URL(`${mock.url}/_mock/cf-access/${route}`);
      const req = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(await handleCfAccessRequest(ctx, req, url), route).toBeNull();
    }
    const certsUrl = new URL(`${mock.url}/cf-access/cdn-cgi/access/certs`);
    const certs = await handleCfAccessRequest(ctx, new Request(certsUrl), certsUrl);
    expect(certs?.service).toBe("cf_access");
    expect(certs?.response.status).toBe(200);
  });
});
