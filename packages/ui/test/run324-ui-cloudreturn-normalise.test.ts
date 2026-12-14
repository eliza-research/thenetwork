import { describe, expect, test } from "vitest";
import { takeCloudReturn } from "../src/lib/stepLink.ts";

describe("ui-cloudreturn-normalise", () => {
  test("ui-cloudreturn-normalise", () => {
    window.history.replaceState(null, "", "/join?error=%20Sign_In_Expired%20");
    expect(takeCloudReturn()).toBe("CloudReturnExpired");
    window.history.replaceState(null, "", "/join?error=sign_in_refused");
    expect(takeCloudReturn()).toBe("CloudReturnRefused");
    window.history.replaceState(null, "", "/join");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
  });
});
