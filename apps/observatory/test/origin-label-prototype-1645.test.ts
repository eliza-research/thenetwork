import { expect, test } from "vitest";
import { originLabel } from "../web/store.ts";

test("an origin named like an Object prototype member reads as its own label", () => {
  expect(originLabel("toString")).toBe("toString");
  expect(originLabel("constructor")).toBe("constructor");
  expect(originLabel("hasOwnProperty")).toBe("hasOwnProperty");
  expect(originLabel("engine")).toBe("Engine");
  expect(originLabel("new_origin")).toBe("new origin");
});
