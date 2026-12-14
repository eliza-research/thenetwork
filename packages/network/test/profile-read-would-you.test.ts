import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest would you", () => {
  test("would you reads like can you and could you", () => {
    const can = profileReadRequest("can you show me my profile?");
    expect(can).toBeDefined();
    expect(profileReadRequest("would you show me my profile?")).toEqual(can);
    expect(profileReadRequest("would you please show me my profile?")).toEqual(can);
  });

  test("a would-you change request is still not a read", () => {
    expect(profileReadRequest("would you edit my profile?")).toBeUndefined();
    expect(profileReadRequest("would you show me his profile?"))
      .toEqual(profileReadRequest("can you show me his profile?"));
  });
});
