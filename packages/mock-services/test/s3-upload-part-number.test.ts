import { describe, expect, test } from "vitest";
import { handleS3Request } from "../src/services/s3.ts";

function makeCtx() {
  const state = {
    sessionId: "s3-upload-part-test",
    s3Buckets: new Map(),
    s3Multiparts: new Map(),
  };
  let next = 0;
  const ctx = {
    state,
    registry: {
      clock: { now: () => 1_000, iso: () => "1970-01-01T00:00:01.000Z" },
      nextId: () => `mpu-${++next}`,
    },
    baseUrl: "http://mock.local",
  };
  return { ctx: ctx as never, state };
}

async function call(ctx: never, method: string, path: string, body?: string) {
  const url = new URL(`http://mock.local${path}`);
  const res = await handleS3Request(ctx, new Request(url, { method, body }), url);
  expect(res).not.toBeNull();
  return res!;
}

describe("S3 UploadPart part number", () => {
  test("a part number outside 1-10000 (or not an integer) is refused and stores nothing", async () => {
    const { ctx, state } = makeCtx();
    const initiated = await call(ctx, "POST", "/s3/bucket/report.txt?uploads");
    expect(initiated.response.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await initiated.response.text())?.[1];
    expect(uploadId).toBeTruthy();

    for (const bad of ["0", "10001", "1.5", "abc", "-1"]) {
      const res = await call(
        ctx,
        "PUT",
        `/s3/bucket/report.txt?uploadId=${uploadId}&partNumber=${encodeURIComponent(bad)}`,
        "junk",
      );
      expect(res.response.status).toBe(400);
      expect(await res.response.text()).toContain("<Code>InvalidArgument</Code>");
    }
    expect((state.s3Multiparts.get(uploadId) as { parts: Map<number, unknown> }).parts.size).toBe(0);

    const ok = await call(ctx, "PUT", `/s3/bucket/report.txt?uploadId=${uploadId}&partNumber=1`, "hello");
    expect(ok.response.status).toBe(200);
    const parts = (state.s3Multiparts.get(uploadId) as { parts: Map<number, unknown> }).parts;
    expect(parts.size).toBe(1);
    expect(parts.has(1)).toBe(true);
  });
});
