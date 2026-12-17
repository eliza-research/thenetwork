import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

const verifier = (body: BodyInit) => new CloudflareTurnstile("secret",
  (async () => new Response(body, { headers: { "content-type": "application/json" } })) as never,
  3000, "https://verify.example/siteverify");

describe("Turnstile siteverify response cap", () => {
  test("a normal verified answer still passes", async () => {
    const body = JSON.stringify({ success: true, hostname: "example.com", action: "otp" });
    await expect(verifier(body).verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(true);
  });

  test("an oversized verified answer is refused instead of read whole", async () => {
    const body = JSON.stringify({ success: true, hostname: "example.com", action: "otp", pad: "x".repeat(64 * 1024) });
    await expect(verifier(body).verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(false);
  });

  test("a chunked oversized answer with no content-length is refused too", async () => {
    const chunk = new TextEncoder().encode("x".repeat(8192));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"success":true,"hostname":"example.com","action":"otp","pad":"'));
        for (let i = 0; i < 8; i++) controller.enqueue(chunk);
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
      },
    });
    await expect(verifier(stream).verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(false);
  });
});
