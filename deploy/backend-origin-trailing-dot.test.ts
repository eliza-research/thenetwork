import { describe, expect, test } from "vitest";
import { validateBackendOrigin } from "./alchemy-sites.ts";

describe("validateBackendOrigin trailing dot", () => {
  test("a dot-terminated backend host is the same origin without the dot", () => {
    expect(validateBackendOrigin("https://api.example.com./")).toBe("https://api.example.com");
    expect(validateBackendOrigin("https://API.example.com.:8443")).toBe("https://api.example.com:8443");
    expect(validateBackendOrigin("https://api.example.com:443")).toBe("https://api.example.com");
  });

  test("a non-origin value is still refused", () => {
    expect(() => validateBackendOrigin("http://api.example.com.")).toThrow();
    expect(() => validateBackendOrigin("https://api.example.com./sub")).toThrow();
    expect(() => validateBackendOrigin("https://user@api.example.com.")).toThrow();
    expect(validateBackendOrigin("https://api.example.com")).toBe("https://api.example.com");
  });
});
