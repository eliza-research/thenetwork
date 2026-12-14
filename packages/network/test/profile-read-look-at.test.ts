import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest look at", () => {
  test("look at reads the saved profile like show", () => {
    expect(profileReadRequest("show my profile")).toBeDefined();
    expect(profileReadRequest("look at my profile")).toEqual(profileReadRequest("show my profile"));
    expect(profileReadRequest("let me look at my saved profile")).toEqual(profileReadRequest("show my saved profile"));
  });

  test("looking at something else or deleting the profile is not a read", () => {
    expect(profileReadRequest("look at my calendar")).toBeUndefined();
    expect(profileReadRequest("delete my profile")).toBeUndefined();
  });
});
