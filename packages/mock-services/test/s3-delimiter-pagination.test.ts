import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("s3 list delimiter pagination", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("advances past a common prefix instead of returning it again", async () => {
    for (const key of ["a/1", "a/2", "b"]) {
      const put = await fetch(`${mock.url}/s3/public-bucket/${key}`, { method: "PUT", body: key });
      expect(put.status).toBe(200);
    }

    const page1 = await (await fetch(`${mock.url}/s3/public-bucket?list-type=2&delimiter=/&max-keys=1`)).text();
    expect(page1).toContain("<Prefix>a/</Prefix>");
    const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(page1)?.[1];
    expect(token).toBeTruthy();

    const page2 = await (
      await fetch(
        `${mock.url}/s3/public-bucket?list-type=2&delimiter=/&max-keys=1&continuation-token=${encodeURIComponent(token!)}`,
      )
    ).text();
    expect(page2).not.toContain("<Prefix>a/</Prefix>");
    expect(page2).toContain("<Key>b</Key>");
    expect(page2).toContain("<IsTruncated>false</IsTruncated>");
  });
});
