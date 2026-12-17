import { describe, expect, test } from "vitest";
import { handleS3Request } from "../src/services/s3.ts";

function makeCtx() {
  const state = {
    sessionId: "s3-abort-test",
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

async function call(ctx: never, method: string, path: string) {
  const url = new URL(`http://mock.local${path}`);
  const res = await handleS3Request(ctx, new Request(url, { method }), url);
  expect(res).not.toBeNull();
  return res!;
}

describe("S3 AbortMultipartUpload", () => {
  test("an abort naming another key does not delete the upload, and an unknown upload is NoSuchUpload", async () => {
    const { ctx, state } = makeCtx();
    const initiated = await call(ctx, "POST", "/s3/bucket/report.txt?uploads");
    expect(initiated.response.status).toBe(200);
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await initiated.response.text())?.[1];
    expect(uploadId).toBeTruthy();

    const wrongKey = await call(ctx, "DELETE", `/s3/bucket/other.txt?uploadId=${uploadId}`);
    expect(wrongKey.response.status).toBe(404);
    expect(await wrongKey.response.text()).toContain("<Code>NoSuchUpload</Code>");
    expect(state.s3Multiparts.has(uploadId)).toBe(true);

    const unknown = await call(ctx, "DELETE", "/s3/bucket/report.txt?uploadId=mpu-unknown");
    expect(unknown.response.status).toBe(404);
    expect(await unknown.response.text()).toContain("<Code>NoSuchUpload</Code>");
    expect(state.s3Multiparts.has(uploadId)).toBe(true);

    const aborted = await call(ctx, "DELETE", `/s3/bucket/report.txt?uploadId=${uploadId}`);
    expect(aborted.response.status).toBe(204);
    expect(state.s3Multiparts.has(uploadId)).toBe(false);
  });
});
