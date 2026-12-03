import { describe, expect, it } from "vitest";
import {
  SVC_ID_HEADER,
  SVC_SIG_HEADER,
  SVC_TS_HEADER,
  svcSign,
  svcVerify,
} from "../src/svc/svc-auth";

const SECRET = "a".repeat(32);

describe("svcVerify strict timestamp parsing", () => {
  it("returns reason 'missing' when x-ntwrk-svc-ts is absent, empty, whitespace, or non-integer", async () => {
    const base = {
      method: "POST",
      path: "/internal/ping",
      body: "{}",
      nowS: 1_700_000_000,
    };

    for (const rawTs of [null, "", "   ", "1.7e9", "0x6553f100", "1700000000.5", "-10"]) {
      const headers = new Headers({
        [SVC_ID_HEADER]: "req-12345678",
        [SVC_SIG_HEADER]: "0".repeat(64),
      });
      if (rawTs !== null) headers.set(SVC_TS_HEADER, rawTs);
      const res = await svcVerify(SECRET, { ...base, headers });
      expect(res).toEqual({ ok: false, reason: "missing" });
    }
  });

  it("still verifies valid signed requests and rejects stale valid integer timestamps", async () => {
    const nowS = 1_700_000_000;
    const signed = await svcSign(SECRET, {
      method: "POST",
      path: "/internal/ping",
      id: "req-12345678",
      body: "{}",
      nowS,
    });
    const headers = new Headers(signed);

    const ok = await svcVerify(SECRET, {
      method: "POST",
      path: "/internal/ping",
      body: "{}",
      headers,
      nowS,
    });
    expect(ok).toEqual({ ok: true, id: "req-12345678" });

    const stale = await svcVerify(SECRET, {
      method: "POST",
      path: "/internal/ping",
      body: "{}",
      headers,
      nowS: nowS + 10_000,
    });
    expect(stale).toEqual({ ok: false, reason: "stale" });
  });
});
