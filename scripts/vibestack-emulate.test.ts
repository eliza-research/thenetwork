import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { computeContractHash, manifestStatus, saveManifest } from "../tools/vibestack/vibestack/emulate/registry.ts";
import { refreshManifestHashes } from "./vibestack-emulate.ts";

test("a hash refresh preserves only unchanged emulator receipts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emulator-receipt-"));
  try {
    const source = path.join(root, "provider.ts");
    fs.writeFileSync(source, "export const version = 1");
    const files = ["provider.ts"];
    saveManifest(root, { version: 1, entries: [{
      service: "fixture", kind: "http", provider: "vibestack-custom", baseUrlEnv: "FIXTURE_URL", files,
      status: "verified", contractHash: computeContractHash(root, files),
      verifiedAt: "2026-12-03T12:00:00Z", verifiedEndpoints: ["GET /balances"],
    }] });
    const current = () => manifestStatus(root).entries[0]!;
    refreshManifestHashes(root);
    expect(current().effectiveStatus).toBe("verified");
    fs.writeFileSync(source, "export const version = 2");
    expect(current().effectiveStatus).toBe("stale");
    expect(() => refreshManifestHashes(root)).toThrow(/fixture/);
    expect(current().effectiveStatus).toBe("stale");
    expect(refreshManifestHashes(root, undefined, { verified: "downgrade" }).downgraded).toEqual(["fixture"]);
    refreshManifestHashes(root);
    expect(current().effectiveStatus).toBe("unverified");
    expect(current().verifiedEndpoints).toBeUndefined();
    expect(current().verifiedAt).toBeUndefined();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
