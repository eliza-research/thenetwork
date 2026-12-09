import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 multipart upload part number validation", () => {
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

  async function putPart(key: string, uploadId: string, partNumber: string, body: string) {
    const res = await fetch(
      `${mock.url}/s3/uploads-bucket/${key}?partNumber=${encodeURIComponent(partNumber)}&uploadId=${encodeURIComponent(uploadId)}`,
      { method: "PUT", body },
    );
    return { status: res.status, text: await res.text() };
  }

  it("rejects part numbers outside 1..10000 and non-integer part numbers", async () => {
    const uploadId = await initiate("range.bin");
    for (const bad of ["0", "-1", "10001", "abc", "1abc", "1.5"]) {
      const res = await putPart("range.bin", uploadId, bad, "x");
      expect(res.status, `partNumber=${bad}`).toBe(400);
      expect(res.text).toContain("InvalidArgument");
    }
  });

  it("still accepts boundary part numbers and completes the upload", async () => {
    const uploadId = await initiate("ok.bin");
    expect((await putPart("ok.bin", uploadId, "1", "hello-")).status).toBe(200);
    expect((await putPart("ok.bin", uploadId, "10000", "world")).status).toBe(200);

    const complete = await fetch(
      `${mock.url}/s3/uploads-bucket/ok.bin?uploadId=${encodeURIComponent(uploadId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body:
          `<CompleteMultipartUpload>` +
          `<Part><PartNumber>1</PartNumber><ETag>"a"</ETag></Part>` +
          `<Part><PartNumber>10000</PartNumber><ETag>"b"</ETag></Part>` +
          `</CompleteMultipartUpload>`,
      },
    );
    expect(complete.status).toBe(200);
    const got = await fetch(`${mock.url}/s3/uploads-bucket/ok.bin`);
    expect(await got.text()).toBe("hello-world");
  });
});
