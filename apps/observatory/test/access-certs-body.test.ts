// The Access certs fetch timeout must cover the response body, not only the
// headers, and the JWKS body must be capped: a certs endpoint (or a path to it)
// that trickles or floods the body otherwise hangs staff sign-in past
// timeoutMs and buffers an unbounded body in the observatory process.
import { describe, expect, test } from "vitest";
import { AccessVerifier } from "../src/staff.ts";

const AUD = "aud-1";
const ISS = "https://ntwrk.cloudflareaccess.com";
const b64 = (s: string | ArrayBuffer) =>
  Buffer.from(typeof s === "string" ? s : new Uint8Array(s)).toString("base64url");

async function keys() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const now = Math.floor(Date.now() / 1000);
  const claims = { aud: [AUD], iss: ISS, email: "ana@example.org", iat: now - 30, exp: now + 3600 };
  const head = `${b64(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  const token = `${head}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(head)))}`;
  return { jwk, token };
}

describe("Access certs response body", () => {
  test("a body that trickles past the timeout fails as timed out, not as a late success", async () => {
    const { jwk, token } = await keys();
    const full = JSON.stringify({ keys: [jwk] });
    const fetch = async () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(full.slice(0, 10)));
        await new Promise((r) => setTimeout(r, 1_500));
        controller.enqueue(new TextEncoder().encode(full.slice(10)));
        controller.close();
      },
    }), { headers: { "content-type": "application/json" } });
    const v = new AccessVerifier({ team: "ntwrk", aud: AUD, timeoutMs: 200, fetch });
    const t0 = Date.now();
    expect(await v.verify(token)).toEqual({ error: expect.stringContaining("timed out") });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  test("an oversize JWKS body is refused instead of buffered whole", async () => {
    const { jwk, token } = await keys();
    const fetch = async () => Response.json({ keys: [jwk], pad: "x".repeat(300_000) });
    const v = new AccessVerifier({ team: "ntwrk", aud: AUD, timeoutMs: 5_000, fetch });
    expect(await v.verify(token)).toEqual({ error: expect.stringContaining("signing keys unavailable") });
  });

  test("a normal JWKS body still verifies", async () => {
    const { jwk, token } = await keys();
    const v = new AccessVerifier({ team: "ntwrk", aud: AUD, fetch: async () => Response.json({ keys: [jwk] }) });
    expect(await v.verify(token)).toMatchObject({ email: "ana@example.org" });
  });
});
