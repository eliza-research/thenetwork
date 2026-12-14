import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest pull up", () => {
  test("pull up reads the saved profile like show", () => {
    expect(profileReadRequest("show my profile")).toBeDefined();
    expect(profileReadRequest("pull up my profile")).toEqual(profileReadRequest("show my profile"));
    expect(profileReadRequest("please pull up my saved profile")).toEqual(profileReadRequest("show my saved profile"));
  });

  test("pulling up something else or deleting the profile is not a read", () => {
    expect(profileReadRequest("pull up my calendar")).toBeUndefined();
    expect(profileReadRequest("delete my profile")).toBeUndefined();
  });
});
