import { describe, expect, test } from "vitest";
import { parseDevicectlOutput } from "../src/devices/bridge.ts";

const HEADER = [
  "Name                Hostname             Identifier                             State                Model",
  "-----------------   ------------------   ------------------------------------   ------------------   ----------------",
].join("\n");

function row(state: string): string {
  return `${HEADER}\nFarhan iPhone       farhan-iphone.local  00008110-001A2B3C4D5E6F7A              ${state.padEnd(20)} iPhone 16 Pro`;
}

describe("parseDevicectlOutput connection state", () => {
  test("unavailable and disconnected devices are offline, not online", () => {
    expect(parseDevicectlOutput(row("unavailable"))[0]?.connectionState).toBe("offline");
    expect(parseDevicectlOutput(row("disconnected"))[0]?.connectionState).toBe("offline");
  });

  test("available and connected devices stay online; unpaired/locked stay unauthorized", () => {
    expect(parseDevicectlOutput(row("available (paired)"))[0]?.connectionState).toBe("online");
    expect(parseDevicectlOutput(row("connected"))[0]?.connectionState).toBe("online");
    expect(parseDevicectlOutput(row("unpaired"))[0]?.connectionState).toBe("unauthorized");
    expect(parseDevicectlOutput(row("locked"))[0]?.connectionState).toBe("unauthorized");
    expect(parseDevicectlOutput(row("unlocked"))[0]?.connectionState).toBe("offline");
  });
});
