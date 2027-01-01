import { describe, expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

describe("parseRunLog BOM handling", () => {
  test("a UTF-8 BOM before the first record does not break parsing", () => {
    const records = parseRunLog("\uFEFF{\"t\":1,\"type\":\"network_error\",\"error\":\"x\"}\n{\"t\":2,\"type\":\"network_error\",\"error\":\"y\"}\n");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ t: 1, type: "network_error" });
  });

  test("a plain log parses as before", () => {
    expect(parseRunLog("{\"t\":1,\"type\":\"network_error\",\"error\":\"x\"}\n")).toHaveLength(1);
    expect(parseRunLog("")).toEqual([]);
  });
});
