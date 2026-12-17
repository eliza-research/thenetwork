import { createServer } from "node:https";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createLoopbackTlsBundle, type LoopbackTlsBundle } from "./tls.ts";

describe("loopback HTTPS fetch redirects", () => {
  let bundle: LoopbackTlsBundle;
  let base: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    bundle = createLoopbackTlsBundle();
    const server = createServer({ key: bundle.keyPem, cert: bundle.certPem }, (req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/target" });
        res.end();
      } else if (req.url === "/replay") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.method === "POST") {
            res.writeHead(307, { location: "/echo" });
            res.end();
          } else {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`${req.method}:${Buffer.concat(chunks).toString()}`);
          }
        });
      } else if (req.url === "/echo") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`${req.method}:${Buffer.concat(chunks).toString()}`);
        });
      } else if (req.url === "/loop") {
        res.writeHead(302, { location: "/loop" });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("target");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no server address");
    base = `https://127.0.0.1:${address.port}`;
    close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    await close();
    bundle.cleanup();
  });

  test("follow (the default) resolves a redirect to its target", async () => {
    const res = await bundle.fetch(`${base}/redirect`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("target");
  });

  test("manual returns the redirect as-is and error rejects", async () => {
    const manual = await bundle.fetch(`${base}/redirect`, { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe("/target");
    await expect(bundle.fetch(`${base}/redirect`, { redirect: "error" })).rejects.toThrow(/redirect/);
  });

  test("307 replays method and body", async () => {
    const res = await bundle.fetch(`${base}/replay`, { method: "POST", body: "payload" });
    expect(await res.text()).toBe("POST:payload");
  });

  test("a redirect loop is refused instead of followed forever", async () => {
    await expect(bundle.fetch(`${base}/loop`)).rejects.toThrow(/redirect/i);
  });
});
