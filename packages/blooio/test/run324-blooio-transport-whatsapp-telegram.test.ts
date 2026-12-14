import { describe, expect, test } from "vitest";
import { toTransport } from "../src/blooio/client.ts";

describe("blooio-transport-whatsapp-telegram", () => {
  test("blooio-transport-whatsapp-telegram", () => {
    expect(toTransport("whatsapp")).toBe("whatsapp"); expect(toTransport("telegram")).toBe("telegram"); expect(toTransport("mcp")).toBe("mcp"); expect(toTransport("sim")).toBe("sim");
    expect(toTransport("imessage")).toBe("imessage"); expect(toTransport("carrier-pigeon")).toBeUndefined();
  });
});
