import { describe, expect, it } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

describe("parseRunLog record shape validation", () => {
  it("rejects valid JSON primitives, arrays, unknown types, and missing timestamps", () => {
    expect(() => parseRunLog("null")).toThrow(/line 1/);
    expect(() => parseRunLog("[]")).toThrow(/line 1/);
    expect(() => parseRunLog('{"t":"bad","type":"network_error","error":"x"}')).toThrow(/timestamp/);
    expect(() => parseRunLog('{"t":1,"type":"not_a_real_type"}')).toThrow(/unknown record type/);
  });

  it("rejects structurally incomplete message, network_log, persona, and proposal records", () => {
    expect(() => parseRunLog('{"t":1,"type":"message"}')).toThrow(/message/);
    expect(() => parseRunLog('{"t":1,"type":"network_log","kind":"x"}')).toThrow(/network_log/);
    expect(() => parseRunLog('{"t":1,"type":"persona"}')).toThrow(/persona/);
    expect(() => parseRunLog('{"t":1,"type":"proposal","proposal":{}}')).toThrow(/proposal/);
  });

  it("parses well-formed run log records and preserves original line numbers across blank lines", () => {
    const valid = parseRunLog(
      '{"t":1,"type":"network_error","error":"ok"}\n\n{"t":2,"type":"message","msg":{"id":"m1","ts":2,"direction":"outbound","memberId":"u1","body":"hi","status":"sent"}}',
    );
    expect(valid).toHaveLength(2);
    expect(() => parseRunLog('{"t":1,"type":"network_error","error":"ok"}\n\nnull')).toThrow(/line 3/);
  });
});
