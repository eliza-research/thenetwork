import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 multipart complete ETag validation", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("rejects a complete whose part ETag does not match without storing the object or consuming the upload", async () => {
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);
    const objectUrl = `${mock.url}/s3/etag-bucket/greeting.txt`;

    const initiate = await fetch(`${objectUrl}?uploads`, { method: "POST" });
    expect(initiate.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await initiate.text())?.[1];
    expect(uploadId).toBeTruthy();

    const part1 = await fetch(`${objectUrl}?partNumber=1&uploadId=${uploadId}`, {
      method: "PUT",
      body: "hello ",
    });
    expect(part1.status).toBe(200);
    const etag1 = part1.headers.get("etag");
    expect(etag1).toBeTruthy();

    const part2 = await fetch(`${objectUrl}?partNumber=2&uploadId=${uploadId}`, {
      method: "PUT",
      body: "world",
    });
    expect(part2.status).toBe(200);
    const etag2 = part2.headers.get("etag");
    expect(etag2).toBeTruthy();

    const complete = (secondEtag: string) =>
      fetch(`${objectUrl}?uploadId=${uploadId}`, {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body:
          `<CompleteMultipartUpload>` +
          `<Part><PartNumber>1</PartNumber><ETag>${etag1}</ETag></Part>` +
          `<Part><PartNumber>2</PartNumber><ETag>${secondEtag}</ETag></Part>` +
          `</CompleteMultipartUpload>`,
      });

    const bogus = await complete(`"00000000000000000000000000000000"`);
    expect(bogus.status).toBe(400);
    expect(await bogus.text()).toContain("<Code>InvalidPart</Code>");

    const missing = await fetch(objectUrl);
    expect(missing.status).toBe(404);

    const retry = await complete(etag2!.replaceAll('"', "&quot;"));
    expect(retry.status).toBe(200);
    await retry.text();

    const stored = await fetch(objectUrl);
    expect(stored.status).toBe(200);
    expect(await stored.text()).toBe("hello world");
  });
});
