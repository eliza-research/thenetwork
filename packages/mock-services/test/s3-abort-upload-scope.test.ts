import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 abort multipart is scoped to the upload bucket and key", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  async function initiate(bucket: string, key: string): Promise<string> {
    const res = await fetch(`${mock.url}/s3/${bucket}/${key}?uploads`, { method: "POST" });
    expect(res.status).toBe(200);
    const xml = await res.text();
    const match = /<UploadId>([^<]+)<\/UploadId>/.exec(xml);
    expect(match?.[1]).toBeTruthy();
    return match![1]!;
  }

  it("returns 404 when aborting under another bucket and keeps the upload alive", async () => {
    const uploadId = await initiate("abort-bucket", "a.txt");

    const other = await fetch(`${mock.url}/s3/other-bucket/a.txt?uploadId=${uploadId}`, {
      method: "DELETE",
    });
    expect(other.status).toBe(404);
    expect(await other.text()).toContain("NoSuchUpload");

    const part = await fetch(`${mock.url}/s3/abort-bucket/a.txt?uploadId=${uploadId}&partNumber=1`, {
      method: "PUT",
      body: "hello",
    });
    expect(part.status).toBe(200);
  });

  it("returns 404 when aborting under another key and keeps the upload alive", async () => {
    const uploadId = await initiate("abort-bucket", "a.txt");

    const other = await fetch(`${mock.url}/s3/abort-bucket/b.txt?uploadId=${uploadId}`, {
      method: "DELETE",
    });
    expect(other.status).toBe(404);
    expect(await other.text()).toContain("NoSuchUpload");

    const part = await fetch(`${mock.url}/s3/abort-bucket/a.txt?uploadId=${uploadId}&partNumber=1`, {
      method: "PUT",
      body: "hello",
    });
    expect(part.status).toBe(200);
  });

  it("returns 404 when aborting an unknown upload", async () => {
    const res = await fetch(`${mock.url}/s3/abort-bucket/a.txt?uploadId=mpu-does-not-exist`, {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("NoSuchUpload");
  });

  it("aborts under the owning bucket and key, then a second abort is 404", async () => {
    const uploadId = await initiate("abort-bucket", "a.txt");

    const first = await fetch(`${mock.url}/s3/abort-bucket/a.txt?uploadId=${uploadId}`, {
      method: "DELETE",
    });
    expect(first.status).toBe(204);

    const second = await fetch(`${mock.url}/s3/abort-bucket/a.txt?uploadId=${uploadId}`, {
      method: "DELETE",
    });
    expect(second.status).toBe(404);
    expect(await second.text()).toContain("NoSuchUpload");
  });
});
