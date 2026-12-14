import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 multipart complete part order", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("rejects out-of-order and duplicate parts, then still completes in order", async () => {
    const init = await fetch(`${mock.url}/s3/order-bucket/obj.txt?uploads`, { method: "POST" });
    expect(init.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await init.text())![1]!;

    for (const [partNumber, body] of [[1, "AAAA"], [2, "BBBB"]] as const) {
      const put = await fetch(
        `${mock.url}/s3/order-bucket/obj.txt?partNumber=${partNumber}&uploadId=${uploadId}`,
        { method: "PUT", body },
      );
      expect(put.status).toBe(200);
    }

    const complete = (partNumbers: number[]) =>
      fetch(`${mock.url}/s3/order-bucket/obj.txt?uploadId=${uploadId}`, {
        method: "POST",
        body:
          "<CompleteMultipartUpload>" +
          partNumbers.map((n) => `<Part><PartNumber>${n}</PartNumber></Part>`).join("") +
          "</CompleteMultipartUpload>",
      });

    const reversed = await complete([2, 1]);
    expect(reversed.status).toBe(400);
    expect(await reversed.text()).toContain("<Code>InvalidPartOrder</Code>");

    const duplicate = await complete([1, 1]);
    expect(duplicate.status).toBe(400);
    expect(await duplicate.text()).toContain("<Code>InvalidPartOrder</Code>");

    // A rejected completion must not consume the upload or store a merged object.
    expect((await fetch(`${mock.url}/s3/order-bucket/obj.txt`)).status).toBe(404);

    const ordered = await complete([1, 2]);
    expect(ordered.status).toBe(200);
    expect(await (await fetch(`${mock.url}/s3/order-bucket/obj.txt`)).text()).toBe("AAAABBBB");
  });
});
