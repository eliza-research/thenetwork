import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";
describe("s3 list and parts", () => {
  let mock: MockServicesServer;
  beforeAll(async () => { mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }); });
  afterAll(async () => { await mock.stop(true); });
  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }) });
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${mock.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  it("floors max-keys, validates part numbers and refuses duplicate parts", async () => {
    await fetch(`${mock.url}/s3/bkt/a.txt`, { method: "PUT", body: "a" });
    await fetch(`${mock.url}/s3/bkt/b.txt`, { method: "PUT", body: "b" });
    await fetch(`${mock.url}/s3/bkt/c.txt`, { method: "PUT", body: "c" });
    const list = await (await fetch(`${mock.url}/s3/bkt?list-type=2&max-keys=2.9`)).text();
    expect(list).toContain("<MaxKeys>2</MaxKeys>");
    expect(list).toContain("<KeyCount>2</KeyCount>");
    const init = await (await fetch(`${mock.url}/s3/bkt/big.bin?uploads`, { method: "POST" })).text();
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init)![1]!;
    const badPart = await fetch(`${mock.url}/s3/bkt/big.bin?partNumber=0&uploadId=${uploadId}`, { method: "PUT", body: "x" });
    expect(badPart.status).toBe(400);
    const part = await fetch(`${mock.url}/s3/bkt/big.bin?partNumber=1&uploadId=${encodeURIComponent(` ${uploadId} `)}`, { method: "PUT", body: "hello" });
    expect(part.status).toBe(200);
    const dup = await fetch(`${mock.url}/s3/bkt/big.bin?uploadId=${uploadId}`, { method: "POST", body: "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>" });
    expect(dup.status).toBe(400);
    const done = await fetch(`${mock.url}/s3/bkt/big.bin?uploadId=${uploadId}`, { method: "POST", body: "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>" });
    expect(done.status).toBe(200);
    expect(await (await fetch(`${mock.url}/s3/bkt/big.bin`)).text()).toBe("hello");
  });
});
