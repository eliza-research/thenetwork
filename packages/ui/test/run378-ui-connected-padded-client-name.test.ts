import { describe, expect, test } from "vitest";
import { connectedNameOf } from "../src/components/ConnectedAssistantsView.tsx";

describe("ui-connected-padded-client-name", () => {
  test("ui-connected-padded-client-name", () => {
    expect(connectedNameOf("  Sam Assistant  ", "  Peon  ")).toBe("Sam Assistant (Peon)");
    expect(connectedNameOf("   ", "   ")).toBe("An unnamed assistant"); expect(connectedNameOf("Sam Assistant")).toBe("Sam Assistant");
  });
});
