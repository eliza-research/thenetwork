import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NETWORK_LOGIN_PATH, networkTarget } from "../../core/src/svc/network-delegation.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import {
  createCloudAuthTwinState,
  DEFAULT_CLOUD_SERVICE_SECRET,
  handleCloudLogin,
} from "../src/services/cloud-auth.ts";

const NOW_MS = Date.UTC(2026, 10, 15, 16, 0, 0);
const VERIFIER = "a".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("hex");
const STATE_PARAM = "b".repeat(64);

function authorize(state: ReturnType<typeof createCloudAuthTwinState>, phone: string) {
  const form = new URLSearchParams({
    app: "ntwrk",
    realm: "canonical",
    challenge: CHALLENGE,
    state: STATE_PARAM,
    phone,
  });
  return handleCloudLogin(
    new Request("http://127.0.0.1/cloud/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }),
    new URL("http://127.0.0.1/cloud/authorize"),
    { state, path: "/authorize", seed: "test-seed", nowMs: NOW_MS },
  );
}

async function signedPost(
  state: ReturnType<typeof createCloudAuthTwinState>,
  suffix: "exchange" | "validate",
  body: Record<string, unknown>,
) {
  const path = `${NETWORK_LOGIN_PATH}/${suffix}`;
  const bodyText = JSON.stringify(body);
  const headers = await svcSign(DEFAULT_CLOUD_SERVICE_SECRET, {
    method: "POST",
    path,
    id: "11111111-1111-4111-8111-111111111111",
    body: bodyText,
    nowS: Math.floor(NOW_MS / 1000),
  });
  return handleCloudLogin(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: bodyText,
    }),
    new URL(`http://127.0.0.1${path}`),
    { state, path, seed: "test-seed", nowMs: NOW_MS },
  );
}

describe("cloud-auth authorize phone validation", () => {
  it("rejects a non-E.164 phone instead of issuing an unvalidatable proof", async () => {
    const state = createCloudAuthTwinState();
    const res = await authorize(state, "555-0170");
    expect(res?.response.status).toBe(400);
    expect(await res?.response.json()).toEqual({ error: "invalid_phone" });
    expect(state.codes.size).toBe(0);
  });

  it("still issues, exchanges, and validates a proof for an E.164 phone", async () => {
    const state = createCloudAuthTwinState();
    const auth = await authorize(state, "+12125550170");
    expect(auth?.response.status).toBe(303);
    const code = new URL(auth!.response.headers.get("location")!).searchParams.get("code");
    expect(code).toBeTruthy();

    const target = networkTarget("ntwrk", "canonical");
    const exchanged = await signedPost(state, "exchange", {
      code,
      codeVerifier: VERIFIER,
      target,
    });
    expect(exchanged?.response.status).toBe(200);
    const { proof } = (await exchanged!.response.json()) as { proof: string };

    const validated = await signedPost(state, "validate", { proof, target });
    expect(validated?.response.status).toBe(200);
  });
});
