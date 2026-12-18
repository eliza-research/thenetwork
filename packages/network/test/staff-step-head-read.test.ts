import { describe, expect, test } from "vitest";
import { serviceStaffStep } from "../service/staff-step.ts";

describe("staff step for a HEAD request", () => {
  test("HEAD takes the read step, like GET", () => {
    expect(serviceStaffStep("HEAD", "/postings")).toBe("ReadPostings");
    expect(serviceStaffStep("HEAD", "/review/member-invitations")).toBe("ReadMemberInvitations");
    expect(serviceStaffStep("HEAD", "/venues")).toBe("ReadVenues");
    expect(serviceStaffStep("GET", "/postings")).toBe("ReadPostings");
  });

  test("writes still take the write step, and unknown routes stay unmapped", () => {
    expect(serviceStaffStep("POST", "/postings")).toBe("SavePosting");
    expect(serviceStaffStep("POST", "/review/member-invitations")).toBe("DecideMemberInvitation");
    expect(serviceStaffStep("DELETE", "/postings")).toBe("SavePosting");
    expect(serviceStaffStep("HEAD", "/nope")).toBeUndefined();
  });
});
