import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("S3 CopyObject", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  it("copies the source bytes and content type instead of storing an empty object", async () => {
    const mock = await startMockServices({ seed: 43 });
    servers.push(mock);

    const put = await fetch(`${mock.url}/s3/src-bucket/photos/cat photo.txt`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "hello copy",
    });
    expect(put.status).toBe(200);

    const copy = await fetch(`${mock.url}/s3/dst-bucket/copies/cat.txt`, {
      method: "PUT",
      headers: { "x-amz-copy-source": "/src-bucket/photos/cat%20photo.txt" },
    });
    expect(copy.status).toBe(200);
    const copyXml = await copy.text();
    expect(copyXml).toContain("<CopyObjectResult");
    expect(copyXml).toContain("<ETag>");

    const got = await fetch(`${mock.url}/s3/dst-bucket/copies/cat.txt`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("text/plain");
    expect(await got.text()).toBe("hello copy");
  });

  it("returns NoSuchKey for a missing source and does not create the destination", async () => {
    const mock = await startMockServices({ seed: 43 });
    servers.push(mock);

    await fetch(`${mock.url}/s3/src-bucket/present.txt`, { method: "PUT", body: "x" });

    const copy = await fetch(`${mock.url}/s3/dst-bucket/out.txt`, {
      method: "PUT",
      headers: { "x-amz-copy-source": "src-bucket/missing.txt" },
    });
    expect(copy.status).toBe(404);
    expect(await copy.text()).toContain("<Code>NoSuchKey</Code>");

    const got = await fetch(`${mock.url}/s3/dst-bucket/out.txt`);
    expect(got.status).toBe(404);
  });

  it("rejects copying an object onto itself without REPLACE metadata", async () => {
    const mock = await startMockServices({ seed: 43 });
    servers.push(mock);

    await fetch(`${mock.url}/s3/src-bucket/same.txt`, { method: "PUT", body: "same" });

    const copy = await fetch(`${mock.url}/s3/src-bucket/same.txt`, {
      method: "PUT",
      headers: { "x-amz-copy-source": "/src-bucket/same.txt" },
    });
    expect(copy.status).toBe(400);
    expect(await copy.text()).toContain("<Code>InvalidRequest</Code>");

    const got = await fetch(`${mock.url}/s3/src-bucket/same.txt`);
    expect(await got.text()).toBe("same");
  });
});
