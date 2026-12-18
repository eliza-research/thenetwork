import { afterEach, describe, expect, test } from "vitest";
import { keepLinkFragment, takeKeptFragment } from "../src/lib/stepLink.ts";

const installStorage = () => {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  };
  return store;
};

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("keepLinkFragment", () => {
  test("keeping an empty fragment clears an earlier kept link", () => {
    installStorage();
    keepLinkFragment("home-help", "old-link");
    keepLinkFragment("home-help", "");
    expect(takeKeptFragment("home-help")).toBe("");
  });

  test("a kept link is still read back once", () => {
    installStorage();
    keepLinkFragment("home-help", "fresh-link");
    expect(takeKeptFragment("home-help")).toBe("fresh-link");
    expect(takeKeptFragment("home-help")).toBe("");
  });
});
