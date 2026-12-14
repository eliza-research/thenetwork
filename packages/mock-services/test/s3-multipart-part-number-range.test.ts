import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("mock S3 multipart part numbers", () => {
  let mock: MockServicesServer;
  let uploadId: string;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 53 });
    const initiated = await fetch(`${mock.url}/s3/parts-bucket/object.txt?uploads`, { method: "POST" });
    const xml = await initiated.text();
    uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1] ?? "";
    expect(uploadId).not.toBe("");
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  const putPart = (partNumber: string) =>
    fetch(`${mock.url}/s3/parts-bucket/object.txt?uploadId=${uploadId}&partNumber=${encodeURIComponent(partNumber)}`, {
      method: "PUT",
      body: "x",
    });

  test("part numbers outside 1..10000 and non-integer spellings are refused", async () => {
    for (const bad of ["0", "-1", "10001", "1abc", "1.5", "abc", "1e3", "99999999999999999999"]) {
      const res = await putPart(bad);
      expect(res.status, `partNumber=${JSON.stringify(bad)}`).toBe(400);
      expect(await res.text()).toContain("InvalidArgument");
    }
  });

  test("the boundary part numbers 1 and 10000 still upload", async () => {
    expect((await putPart("1")).status).toBe(200);
    expect((await putPart("10000")).status).toBe(200);
  });
});
