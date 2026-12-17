import { describe, expect, test } from "vitest";
import { svcCanonical, svcSign, svcVerify } from "../src/svc/svc-auth.ts";

const SECRET = "svc-auth-canonical-test-secret-0123456789";
const NOW_S = 1_700_000_000;

describe("svc-auth canonical method/path", () => {
  test("a newline in the method or path cannot shift canonical field boundaries", async () => {
    // Before the guard these two requests shared one canonical string:
    // "GET\n/a\nb\n<ts>\n<id>\n<hash>", so a signature minted for the
    // first verified for the second.
    const a = { method: "GET", path: "/a\nb", id: "req-1", body: "{}", nowS: NOW_S };
    const b = { method: "GET\n/a", path: "b", id: "req-1", body: "{}", nowS: NOW_S };
    expect(await svcCanonical(a.method, a.path, NOW_S, a.id, a.body)).toBe(
      await svcCanonical(b.method, b.path, NOW_S, b.id, b.body),
    );
    await expect(svcSign(SECRET, a)).rejects.toThrow(/single-line/);
    await expect(svcSign(SECRET, b)).rejects.toThrow(/single-line/);
  });

  test("verify refuses a newline method/path even with a matching signature", async () => {
    const signed = await svcSign(SECRET, {
      method: "GET",
      path: "/svc/turn",
      id: "req-2",
      body: "{}",
      nowS: NOW_S,
    });
    const headers = new Headers(signed);
    const ok = await svcVerify(SECRET, {
      method: "GET",
      path: "/svc/turn",
      headers,
      body: "{}",
      nowS: NOW_S,
    });
    expect(ok).toEqual({ ok: true, id: "req-2" });
    const shifted = await svcVerify(SECRET, {
      method: "GET\n/svc/turn",
      path: "/svc/turn",
      headers,
      body: "{}",
      nowS: NOW_S,
    });
    expect(shifted).toEqual({ ok: false, reason: "bad_signature" });
  });
});
