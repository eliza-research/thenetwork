import { describe, expect, test } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

const VALID_SETTINGS = {
  endpoint: "https://s3.example.com",
  bucket: "network-media",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret-key",
  region: "auto",
};

describe("ObjectStore hardening", () => {
  test("constructor rejects invalid endpoint scheme, blank/slash bucket, and blank/control credentials", () => {
    expect(() => new ObjectStore({ ...VALID_SETTINGS, endpoint: "file:///etc/passwd" })).toThrow(RangeError);
    expect(() => new ObjectStore({ ...VALID_SETTINGS, endpoint: "not a url" })).toThrow(RangeError);
    expect(() => new ObjectStore({ ...VALID_SETTINGS, bucket: "" })).toThrow(RangeError);
    expect(() => new ObjectStore({ ...VALID_SETTINGS, bucket: "a/b" })).toThrow(RangeError);
    expect(() => new ObjectStore({ ...VALID_SETTINGS, region: "   " })).toThrow(RangeError);
    expect(() => new ObjectStore({ ...VALID_SETTINGS, accessKeyId: "ak\n" })).toThrow(RangeError);
    expect(() => new ObjectStore(VALID_SETTINGS)).not.toThrow();
  });

  test("key-taking methods reject empty, leading-slash, control-char, and path-traversal keys", async () => {
    const store = new ObjectStore(VALID_SETTINGS);
    for (const badKey of ["", "   ", "/leading/slash", "photos/../secret.json", "../escape", "a\x00b", "a\nb"]) {
      await expect(store.write(badKey, "hi")).rejects.toThrow(RangeError);
      await expect(store.delete(badKey)).rejects.toThrow(RangeError);
      await expect(store.stream(badKey)).rejects.toThrow(RangeError);
      expect(() => store.file(badKey)).toThrow(RangeError);
    }
  });

  test("write rejects CRLF/control chars in Content-Type and list rejects control chars in prefix/startAfter", async () => {
    const store = new ObjectStore(VALID_SETTINGS);
    await expect(
      store.write("photos/a.jpg", "abc", { type: "image/jpeg\r\nX-Injected: 1" }),
    ).rejects.toThrow(RangeError);
    await expect(store.list({ prefix: "photos/\n" })).rejects.toThrow(RangeError);
    await expect(store.list({ prefix: "photos/", startAfter: "a\x00b" })).rejects.toThrow(RangeError);
  });
});
