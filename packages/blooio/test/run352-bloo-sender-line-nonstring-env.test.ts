import { describe, expect, test } from "vitest";
import { resolveSenderLine } from "../src/line.ts";

describe("bloo-sender-line-nonstring-env", () => {
  test("bloo-sender-line-nonstring-env", () => {
    expect(() => resolveSenderLine({ BLOOIO_FROM: 12125550101 } as never)).toThrow("BLOOIO_FROM");
    expect(resolveSenderLine({ BLOOIO_FROM: "+12125550101" })).toBe("+12125550101");
    expect(resolveSenderLine({})).toBeUndefined();
  });
});
