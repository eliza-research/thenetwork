import { expect, test } from "vitest";
import { profileShareCommand } from "../service/service.ts";

test("a polite SHARE or UNSHARE answer reads as that answer", () => {
  expect(profileShareCommand("SHARE")).toBe("share");
  expect(profileShareCommand("SHARE please")).toBe("share");
  expect(profileShareCommand("please share")).toBe("share");
  expect(profileShareCommand("please, share")).toBe("share");
  expect(profileShareCommand("thanks, share")).toBe("share");
  expect(profileShareCommand("share, thanks so much")).toBe("share");
  expect(profileShareCommand("UNSHARE")).toBe("unshare");
  expect(profileShareCommand("unshare please")).toBe("unshare");
  expect(profileShareCommand("please unshare")).toBe("unshare");
  expect(profileShareCommand("thank you, unshare")).toBe("unshare");
  expect(profileShareCommand("unshare, thanks")).toBe("unshare");
  expect(profileShareCommand("share:")).toBe("share");
  expect(profileShareCommand("share;")).toBe("share");
  expect(profileShareCommand("unshare:")).toBe("unshare");
  expect(profileShareCommand("thanks! share")).toBe("share");
});

test("phrases that are not a direct share answer stay unread", () => {
  expect(profileShareCommand("share my number please")).toBeUndefined();
  expect(profileShareCommand("please share my number")).toBeUndefined();
  expect(profileShareCommand("don't share please")).toBeUndefined();
  expect(profileShareCommand("she said share please")).toBeUndefined();
  expect(profileShareCommand('"share please"')).toBeUndefined();
  expect(profileShareCommand("if I share, please")).toBeUndefined();
  expect(profileShareCommand("share thanks for nothing")).toBeUndefined();
  expect(profileShareCommand("unshare later please")).toBeUndefined();
  expect(profileShareCommand("please")).toBeUndefined();
});
