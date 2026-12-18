import { APP_IDS, publicAppId, toAppId } from "../src/types.ts";
import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import {
  NETWORK_APP_IDS,
  RELAY_PATH,
  SET_STATE_PATH,
  UPDATES_PATH,
  parseNetworkRouteAuthorityV1,
  type NetworkRouteAuthorityV1,
  type RelaySendRequest,
} from "../src/svc/contract.ts";
import {
  SVC_HEADERS,
  SVC_ID_HEADER,
  SVC_MAX_SKEW_S,
  SVC_MIN_SECRET,
  SVC_SIG_HEADER,
  SVC_TS_HEADER,
  svcCanonical,
  svcSign,
  svcVerify,
} from "../src/svc/svc-auth.ts";

test("Eliza v4 wire paths, headers, and signing canonical form match @elizaos/plugin-network", async () => {
  expect(SET_STATE_PATH).toBe("/internal/set-state");
  expect(RELAY_PATH).toBe("/internal/relay");
  expect(UPDATES_PATH).toBe("/internal/updates");
  expect(APP_IDS.map(publicAppId)).toEqual(NETWORK_APP_IDS);
  expect(NETWORK_APP_IDS.map(toAppId)).toEqual(APP_IDS);
  expect(SVC_HEADERS).toEqual({
    ts: "x-ntwrk-svc-ts",
    id: "x-ntwrk-svc-id",
    sig: "x-ntwrk-svc-sig",
  });
  expect(SVC_TS_HEADER).toBe(SVC_HEADERS.ts);
  expect(SVC_ID_HEADER).toBe(SVC_HEADERS.id);
  expect(SVC_SIG_HEADER).toBe(SVC_HEADERS.sig);
  expect(SVC_MIN_SECRET).toBe(32);

  const secret = "network-local-fixture-secret-32-bytes";
  const nowS = 1_700_000_000;
  const route: NetworkRouteAuthorityV1 = {
    version: 1,
    routeId: "route-1",
    generation: "gen-1",
    audience: "network-staging",
    realmId: "staging",
  };
  const payload: RelaySendRequest = {
    networkAuthority: route,
    memberId: "m_1",
    channel: "blooio",
    app: publicAppId("friendship"),
    messageId: "msg_1",
    itemId: null,
    text: "tell Sam I am outside",
  };
  const body = JSON.stringify(payload);
  const digest = createHash("sha256").update(body).digest("hex");
  const expectedCanonical = `POST\n${RELAY_PATH}\n${nowS}\n${payload.messageId}\n${digest}`;
  const expectedSig = createHmac("sha256", secret).update(expectedCanonical).digest("hex");

  expect(await svcCanonical("POST", RELAY_PATH, nowS, payload.messageId, body)).toBe(expectedCanonical);
  const headers = await svcSign(secret, { method: "POST", path: RELAY_PATH, id: payload.messageId, body, nowS });
  expect(headers).toEqual({
    [SVC_HEADERS.ts]: String(nowS),
    [SVC_HEADERS.id]: payload.messageId,
    [SVC_HEADERS.sig]: expectedSig,
  });

  const verified = await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(headers),
    body,
    nowS,
  });
  expect(verified).toEqual({ ok: true, id: payload.messageId });

  const stale = await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(headers),
    body,
    nowS: nowS + SVC_MAX_SKEW_S + 1,
  });
  expect(stale).toEqual({ ok: false, reason: "stale" });
});

test("svc-auth enforces UTF-8 byte secret length and rejects empty or CR/LF request ids", async () => {
  const nowS = 1_700_000_000;
  const utf832Bytes = "é".repeat(16);
  const utf830Bytes = "é".repeat(15);
  expect(new TextEncoder().encode(utf832Bytes).length).toBe(32);
  expect(new TextEncoder().encode(utf830Bytes).length).toBe(30);

  const signed = await svcSign(utf832Bytes, { method: "POST", path: UPDATES_PATH, id: "msg_utf8", body: "{}", nowS });
  expect(await svcVerify(utf832Bytes, { method: "POST", path: UPDATES_PATH, headers: new Headers(signed), body: "{}", nowS }))
    .toEqual({ ok: true, id: "msg_utf8" });

  await expect(svcSign(utf830Bytes, { method: "POST", path: UPDATES_PATH, id: "msg_short", body: "{}", nowS }))
    .rejects.toThrow(/32/);
  expect(await svcVerify(utf830Bytes, { method: "POST", path: UPDATES_PATH, headers: new Headers(signed), body: "{}", nowS }))
    .toEqual({ ok: false, reason: "no_secret" });

  const secret = "network-local-fixture-secret-32-bytes";
  for (const badId of ["", "msg\nid", "msg\rid", "msg\r\nid"]) {
    await expect(svcSign(secret, { method: "POST", path: RELAY_PATH, id: badId, body: "{}", nowS })).rejects.toThrow();
    const map = new Map<string, string>([
      [SVC_HEADERS.ts, String(nowS)],
      [SVC_HEADERS.id, badId],
      [SVC_HEADERS.sig, "0".repeat(64)],
    ]);
    expect(await svcVerify(secret, {
      method: "POST",
      path: RELAY_PATH,
      headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
      body: "{}",
      nowS,
    })).toEqual({ ok: false, reason: "missing" });
  }
});

test("svcVerify returns missing instead of stale for absent, empty, or whitespace x-ntwrk-svc-ts", async () => {
  const secret = "network-local-fixture-secret-32-bytes";
  const nowS = 1_700_000_000;
  const signed = await svcSign(secret, {
    method: "POST",
    path: RELAY_PATH,
    id: "msg_missing_ts",
    body: "{}",
    nowS,
  });

  const withoutTs = new Headers(signed);
  withoutTs.delete(SVC_TS_HEADER);
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: withoutTs,
    body: "{}",
    nowS,
  })).toEqual({ ok: false, reason: "missing" });

  for (const blankTs of ["", "   ", "\t"]) {
    const map = new Map<string, string>([
      [SVC_TS_HEADER, blankTs],
      [SVC_ID_HEADER, signed[SVC_ID_HEADER]!],
      [SVC_SIG_HEADER, signed[SVC_SIG_HEADER]!],
    ]);
    expect(await svcVerify(secret, {
      method: "POST",
      path: RELAY_PATH,
      headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
      body: "{}",
      nowS,
    })).toEqual({ ok: false, reason: "missing" });
  }
});

test("svcVerify rejects absent, empty, or whitespace x-ntwrk-svc-ts at epoch 0 while accepting explicit 0", async () => {
  const secret = "network-local-fixture-secret-32-bytes";
  // At epoch 0, Number(null) / Number("") / Number("   ") === 0 must NOT bypass missing-header rejection.
  const signedAtZero = await svcSign(secret, {
    method: "POST",
    path: RELAY_PATH,
    id: "msg_epoch0",
    body: "{}",
    nowS: 0,
  });
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signedAtZero),
    body: "{}",
    nowS: 0,
  })).toEqual({ ok: true, id: "msg_epoch0" });

  const zeroWithoutTs = new Headers(signedAtZero);
  zeroWithoutTs.delete(SVC_TS_HEADER);
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: zeroWithoutTs,
    body: "{}",
    nowS: 0,
  })).toEqual({ ok: false, reason: "missing" });

  for (const blankTs of ["", "   "]) {
    const map = new Map<string, string>([
      [SVC_TS_HEADER, blankTs],
      [SVC_ID_HEADER, signedAtZero[SVC_ID_HEADER]!],
      [SVC_SIG_HEADER, signedAtZero[SVC_SIG_HEADER]!],
    ]);
    expect(await svcVerify(secret, {
      method: "POST",
      path: RELAY_PATH,
      headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
      body: "{}",
      nowS: 0,
    })).toEqual({ ok: false, reason: "missing" });
  }
});

test("svcVerify rejects non-canonical x-ntwrk-svc-ts formats and accepts canonical 1-12 digit unix seconds", async () => {
  const secret = "network-local-fixture-secret-32-bytes";
  const nowS = 1_700_000_000;
  const signed = await svcSign(secret, {
    method: "POST",
    path: RELAY_PATH,
    id: "msg_ts_fmt",
    body: "{}",
    nowS,
  });

  const nonCanonical = [
    "0x6553f100",
    "0o14524770400",
    "0b1100101010100111111000100000000",
    "1700000000.0",
    "1700000000.5",
    "1.7e9",
    "17e8",
    "+1700000000",
    "01700000000",
    "00",
    " 1700000000",
    "1700000000 ",
    "-1",
    "-0",
    "1700000000000",
    "1700000000abc",
  ];

  for (const badTs of nonCanonical) {
    const map = new Map<string, string>([
      [SVC_TS_HEADER, badTs],
      [SVC_ID_HEADER, signed[SVC_ID_HEADER]!],
      [SVC_SIG_HEADER, signed[SVC_SIG_HEADER]!],
    ]);
    expect(
      await svcVerify(secret, {
        method: "POST",
        path: RELAY_PATH,
        headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
        body: "{}",
        nowS,
      }),
      `expected missing for ${JSON.stringify(badTs)}`,
    ).toEqual({ ok: false, reason: "missing" });
  }

  // Canonical 12-digit boundary still verifies, and exact ±SVC_MAX_SKEW_S window is preserved.
  const max12 = 999_999_999_999;
  const signedMax = await svcSign(secret, {
    method: "POST",
    path: RELAY_PATH,
    id: "msg_max12",
    body: "{}",
    nowS: max12,
  });
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signedMax),
    body: "{}",
    nowS: max12,
  })).toEqual({ ok: true, id: "msg_max12" });
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signed),
    body: "{}",
    nowS: nowS + SVC_MAX_SKEW_S,
  })).toEqual({ ok: true, id: "msg_ts_fmt" });
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signed),
    body: "{}",
    nowS: nowS - SVC_MAX_SKEW_S,
  })).toEqual({ ok: true, id: "msg_ts_fmt" });
  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signed),
    body: "{}",
    nowS: nowS - SVC_MAX_SKEW_S - 1,
  })).toEqual({ ok: false, reason: "stale" });
});

test("svcVerify fails closed as stale when nowS or clock produces a non-finite timestamp", async () => {
  const secret = "network-local-fixture-secret-32-bytes";
  const nowS = 1_700_000_000;
  const signed = await svcSign(secret, {
    method: "POST",
    path: RELAY_PATH,
    id: "msg_bad_now",
    body: "{}",
    nowS,
  });

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(await svcVerify(secret, {
      method: "POST",
      path: RELAY_PATH,
      headers: new Headers(signed),
      body: "{}",
      nowS: badNow,
    })).toEqual({ ok: false, reason: "stale" });
  }

  expect(await svcVerify(secret, {
    method: "POST",
    path: RELAY_PATH,
    headers: new Headers(signed),
    body: "{}",
    clock: { now: () => Number.NaN },
  })).toEqual({ ok: false, reason: "stale" });
});

test("parseNetworkRouteAuthorityV1 validates exact Eliza v4 route authority tuples", () => {
  const valid = {
    version: 1,
    routeId: "owned-route",
    generation: "generation-1",
    audience: "network-staging",
    realmId: "staging",
  };
  const parsed = parseNetworkRouteAuthorityV1(valid);
  expect(parsed).toEqual(valid);
  expect(Object.isFrozen(parsed)).toBe(true);

  for (const invalid of [
    null,
    undefined,
    [],
    { ...valid, version: 2 },
    { ...valid, extra: true },
    { ...valid, routeId: "" },
    { ...valid, routeId: "-bad" },
    { ...valid, generation: "bad space" },
    { ...valid, audience: "a".repeat(129) },
    { ...valid, realmId: "r".repeat(65) },
  ]) {
    expect(parseNetworkRouteAuthorityV1(invalid)).toBeUndefined();
  }
});

test("eliza.lock.json pins Eliza v4 develop and the workspace plugin matches the signed contract", async () => {
  const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const lockPath = path.join(repoRoot, "eliza.lock.json");
  expect(existsSync(lockPath)).toBe(true);
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
  expect(lock.branch).toBe("develop");
  expect(typeof lock.remote).toBe("string");
  expect(String(lock.remote)).toMatch(/^https:\/\/github\.com\/elizaOS\/eliza\.git$/);
  expect(typeof lock.commit).toBe("string");
  expect(String(lock.commit)).toMatch(/^[0-9a-f]{40}$/);

  const pluginRoot = path.join(repoRoot, "packages", "plugin-network");
  const vibePath = path.join(pluginRoot, "src", "index.vibe");
  const distPath = path.join(pluginRoot, "dist", "src", "index.js");
  expect(createRequire(import.meta.url).resolve("@elizaos/plugin-network")).toBe(realpathSync(distPath));

  const vibeSource = readFileSync(vibePath, "utf8");
  for (const endpoint of [SET_STATE_PATH, RELAY_PATH, UPDATES_PATH]) {
    expect(vibeSource).toContain(`"${endpoint}"`);
  }
  for (const header of [SVC_TS_HEADER, SVC_ID_HEADER, SVC_SIG_HEADER]) {
    expect(vibeSource).toContain(`"${header}"`);
  }
  expect(vibeSource).toMatch(/POST\\n\$\{[^}]+\}\\n\$\{[^}]+\}\\n\$\{[^}]+\}\\n\$\{[^}]+\}/);
  expect(vibeSource).toMatch(new RegExp(`(?:<|>=)\\s*${SVC_MIN_SECRET}\\b`));

  const plugin = await import("@elizaos/plugin-network");
  expect(typeof plugin.createNetworkEdgePlugin).toBe("function");
  expect(typeof plugin.postNetwork).toBe("function");
  expect(typeof plugin.NetworkUnavailable).toBe("function");
});
