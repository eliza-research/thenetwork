import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

describe("ObjectStore Blob writes", () => {
  test("a Blob write keeps the Blob's own content type unless one is given", async () => {
    const seenTypes: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seenTypes.push(req.headers["content-type"]);
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { etag: '"test"' });
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server has no port");
      const store = new ObjectStore({
        endpoint: `http://127.0.0.1:${address.port}`,
        bucket: "photos",
        accessKeyId: "test-access",
        secretAccessKey: "test-secret",
        region: "us-east-1",
      });
      await store.write("a.png", new Blob(["png"], { type: "image/png" }));
      await store.write("b.png", new Blob(["png"], { type: "image/png" }), { type: "image/webp" });
      expect(seenTypes).toEqual(["image/png", "image/webp"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
