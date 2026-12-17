import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("S3 ListObjectsV2 encoding-type=url", () => {
  let mock: Awaited<ReturnType<typeof startMockServices>>;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    const put = await fetch(
      `${mock.url}/s3/encoding-bucket/photos/my%20file%20(1).png`,
      { method: "PUT", body: "photo" },
    );
    expect(put.status).toBe(200);
  });

  afterAll(async () => {
    await mock.close();
  });

  it("url-encodes Prefix and Key and returns EncodingType", async () => {
    const response = await fetch(
      `${mock.url}/s3/encoding-bucket?list-type=2&encoding-type=url&prefix=photos/my%20`,
    );
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain("<EncodingType>url</EncodingType>");
    expect(xml).toContain("<Prefix>photos/my+</Prefix>");
    expect(xml).toContain("<Key>photos/my+file+%281%29.png</Key>");
  });

  it("returns raw keys and no EncodingType without the parameter", async () => {
    const response = await fetch(
      `${mock.url}/s3/encoding-bucket?list-type=2&prefix=photos/my%20`,
    );
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain("<Key>photos/my file (1).png</Key>");
    expect(xml).not.toContain("<EncodingType>");
  });
});
