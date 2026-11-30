import { describe, expect, test } from "vitest";
import {
  SVC_ID_HEADER,
  SVC_SIG_HEADER,
  SVC_TS_HEADER,
  svcSign,
  svcVerify,
} from "../src/svc/svc-auth.ts";

const SECRET = "s".repeat(32);

describe("svcVerify timestamp and header validation", () => {
  test("returns 'missing' when x-ntwrk-svc-ts is absent or blank instead of coercing to 0", async () => {
    const body = '{"hello":"world"}';
    const signedAtZero = await svcSign(SECRET, {
      method: "POST",
      path: "/internal/turn",
      id: "msg-1",
      body,
      nowS: 0,
    });

    // Missing timestamp header at normal wall-clock time must be "missing", not "stale".
    const missingAtNow = new Headers(signedAtZero);
    missingAtNow.delete(SVC_TS_HEADER);
    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: missingAtNow,
        body,
        nowS: 1_700_000_000,
      }),
    ).toEqual({ ok: false, reason: "missing" });

    // Missing timestamp header near epoch 0 must NOT pass verification as ts=0.
    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: missingAtNow,
        body,
        nowS: 10,
      }),
    ).toEqual({ ok: false, reason: "missing" });

    // Blank / whitespace-only timestamp header must also return "missing".
    const blankTs = new Headers(signedAtZero);
    blankTs.set(SVC_TS_HEADER, "   ");
    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: blankTs,
        body,
        nowS: 10,
      }),
    ).toEqual({ ok: false, reason: "missing" });
  });

  test("rejects non-integer or malformed x-ntwrk-svc-ts values", async () => {
    const body = '{"ok":true}';
    const nowS = 1_700_000_000;
    const valid = await svcSign(SECRET, {
      method: "POST",
      path: "/internal/deliver",
      id: "del-1",
      body,
      nowS,
    });

    for (const badTs of ["1700000000.5", "1.7e9", "+1700000000", "0x6553f100", "-10"]) {
      const headers = new Headers(valid);
      headers.set(SVC_TS_HEADER, badTs);
      expect(
        await svcVerify(SECRET, {
          method: "POST",
          path: "/internal/deliver",
          headers,
          body,
          nowS,
        }),
      ).toEqual({ ok: false, reason: "missing" });
    }
  });

  test("rejects whitespace-only id or signature headers and accepts valid signed requests", async () => {
    const body = '{"msg":"hi"}';
    const nowS = 1_700_000_000;
    const valid = await svcSign(SECRET, {
      method: "POST",
      path: "/internal/turn",
      id: "msg-42",
      body,
      nowS,
    });

    const makeGetter = (entries: Record<string, string>) => ({
      get: (name: string) => entries[name.toLowerCase()] ?? null,
    });

    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: makeGetter({ ...valid, [SVC_ID_HEADER]: "   " }),
        body,
        nowS,
      }),
    ).toEqual({ ok: false, reason: "missing" });

    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: makeGetter({ ...valid, [SVC_SIG_HEADER]: "   " }),
        body,
        nowS,
      }),
    ).toEqual({ ok: false, reason: "missing" });

    expect(
      await svcVerify(SECRET, {
        method: "POST",
        path: "/internal/turn",
        headers: new Headers(valid),
        body,
        nowS: nowS + 15,
      }),
    ).toEqual({ ok: true, id: "msg-42" });
  });
});
