import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 multipart complete part list validation", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function initiate(key: string): Promise<string> {
    const res = await fetch(`${mock.url}/s3/uploads-bucket/${key}?uploads`, { method: "POST" });
    expect(res.status).toBe(200);
    const xml = await res.text();
    const m = /<UploadId>([^<]+)<\/UploadId>/.exec(xml);
    expect(m).toBeTruthy();
    return m![1]!;
  }

  async function putPart(key: string, uploadId: string, partNumber: number, body: string) {
    const res = await fetch(
      `${mock.url}/s3/uploads-bucket/${key}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`,
      { method: "PUT", body },
    );
    expect(res.status).toBe(200);
  }

  async function complete(key: string, uploadId: string, partNumbers: number[]) {
    const parts = partNumbers
      .map((n) => `<Part><PartNumber>${n}</PartNumber><ETag>"etag-${n}"</ETag></Part>`)
      .join("");
    const res = await fetch(`${mock.url}/s3/uploads-bucket/${key}?uploadId=${encodeURIComponent(uploadId)}`, {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
    });
    return { status: res.status, text: await res.text() };
  }

  it("rejects a duplicate part number instead of duplicating its bytes", async () => {
    const uploadId = await initiate("dup.bin");
    await putPart("dup.bin", uploadId, 1, "hello-");
    await putPart("dup.bin", uploadId, 2, "world");

    const dup = await complete("dup.bin", uploadId, [1, 1, 2]);
    expect(dup.status).toBe(400);
    expect(dup.text).toContain("InvalidPartOrder");

    const ok = await complete("dup.bin", uploadId, [1, 2]);
    expect(ok.status).toBe(200);

    const got = await fetch(`${mock.url}/s3/uploads-bucket/dup.bin`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello-world");
  });

  it("rejects completing an upload with no parts", async () => {
    const uploadId = await initiate("empty.bin");
    const res = await complete("empty.bin", uploadId, []);
    expect(res.status).toBe(400);
  });

  it("rejects an explicitly empty part list even when parts were uploaded", async () => {
    const uploadId = await initiate("empty-list.bin");
    await putPart("empty-list.bin", uploadId, 1, "hello");

    const res = await complete("empty-list.bin", uploadId, []);
    expect(res.status).toBe(400);
    expect(res.text).toContain("MalformedXML");

    const ok = await complete("empty-list.bin", uploadId, [1]);
    expect(ok.status).toBe(200);

    const got = await fetch(`${mock.url}/s3/uploads-bucket/empty-list.bin`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
  });
});
