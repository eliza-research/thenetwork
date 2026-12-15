import { describe, expect, test } from "vitest";
import { sanitizeCleanRoomOutcomes } from "../src/trajectory/exporter.ts";

describe("core-exporter-thought-process-key", () => {
  test("core-exporter-thought-process-key", () => {
    { const out = sanitizeCleanRoomOutcomes({ runLog: { thoughtProcess: "secret", chatHistory: "secret", ok: 1 } }); expect(JSON.stringify(out.outcomes)).not.toContain("secret"); expect(out.strippedCotKeys).toContain("thoughtProcess"); }
    { const out = sanitizeCleanRoomOutcomes({ runLog: { reasoning: "secret", ok: 1 } }); expect(JSON.stringify(out.outcomes)).not.toContain("secret"); expect(JSON.stringify(out.outcomes)).toContain("ok"); }
  });
});
