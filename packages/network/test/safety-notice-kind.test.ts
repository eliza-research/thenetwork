import type { MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { runtimeOutboundKind } from "../service/runtime.ts";
import { Mini } from "./mini.ts";

describe("SD-475: safety hold notices map to outbound kind 'safety' outside a turn", () => {
  test("runtimeOutboundKind maps meta.safety to 'safety' outside a reply turn", () => {
    expect(runtimeOutboundKind(false, false, false, true, false)).toBe("safety");
    expect(runtimeOutboundKind(false, false, false, true, true)).toBe("safety");
    expect(runtimeOutboundKind(true, false, false, true, false)).toBe("safety");
    // Inside the member's own causal/active reply turn, reply takes precedence.
    expect(runtimeOutboundKind(true, true, false, true, false)).toBe("reply");
    expect(runtimeOutboundKind(true, false, true, true, false)).toBe("reply");
    // Non-safety sends keep proactive / transactional classification.
    expect(runtimeOutboundKind(false, false, false, false, true)).toBe("proactive");
    expect(runtimeOutboundKind(false, false, false, false, false)).toBe("transactional");
  });

  test("ConsentNetwork.holdMember emits a safety notice outside a turn that maps to kind 'safety'", () => {
    const w = new Mini([{ id: "alice" as MemberId, name: "Alice", age: 28 }]);
    w.sent.length = 0;

    const res = w.net.holdMember("alice" as MemberId, "staff-1", "urgent safety review");
    expect(res.ok).toBe(true);
    expect(w.sent).toHaveLength(1);

    const msg = w.sent[0]!;
    expect(msg.to).toBe("alice");
    expect(msg.meta.safety).toBe(true);
    expect(runtimeOutboundKind(!!msg.reply, false, false, !!msg.meta.safety, !!msg.meta.proactive)).toBe("safety");
  });
});
