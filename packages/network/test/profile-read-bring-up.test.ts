import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest bring up", () => {
  test("bring up reads the saved profile like show", () => {
    expect(profileReadRequest("show my profile")).toBeDefined();
    expect(profileReadRequest("bring up my profile")).toEqual(profileReadRequest("show my profile"));
    expect(profileReadRequest("please bring up my saved profile")).toEqual(profileReadRequest("show my saved profile"));
  });

  test("bringing up something else or deleting the profile is not a read", () => {
    expect(profileReadRequest("bring up my calendar")).toBeUndefined();
    expect(profileReadRequest("delete my profile")).toBeUndefined();
  });
});
