import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest display", () => {
  test("display reads the saved profile like show and see", () => {
    expect(profileReadRequest("show my profile")).toBeDefined();
    expect(profileReadRequest("display my profile")).toEqual(profileReadRequest("show my profile"));
    expect(profileReadRequest("can you display me my saved profile?")).toEqual(profileReadRequest("can you show me my saved profile?"));
    expect(profileReadRequest("let me display my profile")).toEqual(profileReadRequest("let me see my profile"));
  });

  test("displaying something else or editing is not a profile read", () => {
    expect(profileReadRequest("display my photos")).toBeUndefined();
    expect(profileReadRequest("edit my profile")).toBeUndefined();
  });
});
