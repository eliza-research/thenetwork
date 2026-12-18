import { describe, expect, test } from "vitest";
import { serviceFromEnv } from "../src/sources/service.ts";

const env = (url: string) => ({ NETWORK_SERVICE_URL: url, NETWORK_SERVICE_TOKEN: "t" });

describe("serviceFromEnv URL", () => {
  test("a URL with a query, fragment or credentials, or not a URL at all, is no service", () => {
    expect(serviceFromEnv(env("https://svc.example/base?x=1"))).toBeUndefined();
    expect(serviceFromEnv(env("https://svc.example/base#frag"))).toBeUndefined();
    expect(serviceFromEnv(env("https://user:pass@svc.example"))).toBeUndefined();
    expect(serviceFromEnv(env("not a url"))).toBeUndefined();
    expect(serviceFromEnv(env("ftp://svc.example"))).toBeUndefined();
  });

  test("a plain service URL and a path prefix keep their reading", () => {
    expect(serviceFromEnv(env("http://localhost:4848"))).toEqual({ url: "http://localhost:4848", token: "t" });
    expect(serviceFromEnv(env("https://svc.example/base"))).toEqual({ url: "https://svc.example/base", token: "t" });
    expect(serviceFromEnv({ NETWORK_SERVICE_URL: "https://svc.example" })).toBeUndefined();
  });
});
