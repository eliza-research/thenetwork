import { describe, expect, test } from "vitest";
import { readCappedText } from "@thenetwork/core/body";
const req = (declared: string, text = "hello") => ({
  headers: new Headers({ "content-length": declared }),
  body: new Response(text).body,
}) as never;
describe("readCapped Content-Length validation", () => {
  test("malformed declarations are refused and valid ones read", async () => {
    expect(await readCappedText(req("abc"), 100)).toBe("too_large");
    expect(await readCappedText(req("-5"), 100)).toBe("too_large");
    expect(await readCappedText(req("1.5"), 100)).toBe("too_large");
    expect(await readCappedText(req("5, abc"), 100)).toBe("too_large");
    expect(await readCappedText(req("5"), 100)).toBe("hello");
    expect(await readCappedText(req("500"), 100)).toBe("too_large");
  });
});
