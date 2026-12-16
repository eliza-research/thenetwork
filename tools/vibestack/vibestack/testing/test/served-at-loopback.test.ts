import { describe, expect, it } from "vitest";
import { servedAt } from "../../util.ts";

describe("servedAt loopback address", () => {
  it("reads a loopback address with or without a port", () => {
    expect(servedAt("Local: http://localhost:5173/")).toBe("http://localhost:5173/");
    expect(servedAt("Local: http://localhost/")).toBe("http://localhost/");
    expect(servedAt("Listening on http://127.0.0.1")).toBe("http://127.0.0.1");
    expect(servedAt("Server at (http://[::1]/app).")).toBe("http://[::1]/app");
  });

  it("does not read a userinfo address whose host is not loopback", () => {
    expect(servedAt("Local: http://localhost:5173@evil.example/")).toBeUndefined();
    expect(servedAt("Local: http://127.0.0.1@evil.example:5173/")).toBeUndefined();
    expect(servedAt("Local: http://localhost.evil.example:5173/")).toBeUndefined();
  });
});
