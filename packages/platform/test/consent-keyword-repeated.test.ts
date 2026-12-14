import { expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

test("a repeated START or HELP keyword still reads as that keyword", () => {
  expect(detectKeyword("START START")).toBe("start");
  expect(detectKeyword("start start start")).toBe("start");
  expect(detectKeyword("HELP HELP")).toBe("help");
  expect(detectKeyword("UNSTOP UNSTOP")).toBe("start");
  expect(detectKeyword("INFO INFO")).toBe("help");
  expect(detectKeyword("UNSUBSCRIBE UNSUBSCRIBE")).toBe("stop");
});

test("single keywords and mixed words keep their reading", () => {
  expect(detectKeyword("START")).toBe("start");
  expect(detectKeyword("HELP")).toBe("help");
  expect(detectKeyword("STOP")).toBe("stop");
  expect(detectKeyword("START STOP")).toBeUndefined();
  expect(detectKeyword("START PLEASE")).toBeUndefined();
  expect(detectKeyword("HELP ME")).toBeUndefined();
});
