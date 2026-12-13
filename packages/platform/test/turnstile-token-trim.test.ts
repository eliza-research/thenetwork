import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";
describe("Turnstile token trimming", () => {
  test("padded token, ip and action verify trimmed; blank token stays local", async () => {
    const bodies: string[] = [];
    const verifier = new CloudflareTurnstile("secret", (async (_url: string, init: { body: URLSearchParams }) => {
      bodies.push(init.body.toString());
      return Response.json({ success: true, hostname: "example.com", action: "otp" });
    }) as never, 3000, "https://verify.example/siteverify");
    await expect(verifier.verify(" tok ", " 1.2.3.4 ", ["example.com"], " otp ")).resolves.toBe(true);
    expect(bodies[0]).toContain("response=tok");
    expect(bodies[0]).toContain("remoteip=1.2.3.4");
    await expect(verifier.verify("   ", "1.2.3.4")).resolves.toBe(false);
    expect(bodies).toHaveLength(1);
  });
});
