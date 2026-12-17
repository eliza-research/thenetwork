import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServices } from "../src/index.js";

describe("S3 ListParts", () => {
  let services: MockServices | undefined;
  afterEach(async () => {
    await services?.close();
    services = undefined;
  });
  it("pages parts with max-parts and part-number-marker", async () => {
    services = await startMockServices({ port: 0, seed: 42 });
    const objectUrl = services.baseUrl + "/s3/parts-bucket/big.bin";
    const bucket = await fetch(services.baseUrl + "/s3/parts-bucket", { method: "PUT" });
    assert.equal(bucket.status, 200);
    const initiated = await fetch(objectUrl + "?uploads", { method: "POST" });
    assert.equal(initiated.status, 200);
    const initiatedXml = await initiated.text();
    const uploadId = initiatedXml.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
    assert.ok(uploadId);
    for (const partNumber of [2, 1, 3]) {
      const uploaded = await fetch(objectUrl + "?partNumber=" + partNumber + "&uploadId=" + encodeURIComponent(uploadId), { method: "PUT", body: "part-" + partNumber });
      assert.equal(uploaded.status, 200);
    }
    const first = await fetch(objectUrl + "?uploadId=" + encodeURIComponent(uploadId) + "&max-parts=2");
    assert.equal(first.status, 200);
    const firstXml = await first.text();
    assert.match(firstXml, /<ListPartsResult/);
    assert.match(firstXml, /<PartNumber>1<\/PartNumber>/);
    assert.match(firstXml, /<PartNumber>2<\/PartNumber>/);
    assert.doesNotMatch(firstXml, /<PartNumber>3<\/PartNumber>/);
    assert.match(firstXml, /<MaxParts>2<\/MaxParts>/);
    assert.match(firstXml, /<IsTruncated>true<\/IsTruncated>/);
    assert.match(firstXml, /<NextPartNumberMarker>2<\/NextPartNumberMarker>/);
    const second = await fetch(objectUrl + "?uploadId=" + encodeURIComponent(uploadId) + "&max-parts=2&part-number-marker=2");
    assert.equal(second.status, 200);
    const secondXml = await second.text();
    assert.match(secondXml, /<PartNumber>3<\/PartNumber>/);
    assert.doesNotMatch(secondXml, /<PartNumber>1<\/PartNumber>/);
    assert.match(secondXml, /<IsTruncated>false<\/IsTruncated>/);
    assert.doesNotMatch(secondXml, /<NextPartNumberMarker>/);
    const missing = await fetch(objectUrl + "?uploadId=missing-upload");
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /NoSuchUpload/);
  });
});
