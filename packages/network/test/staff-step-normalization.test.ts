import { describe, expect, it } from "vitest";
import { serviceStaffStep } from "../service/staff-step.ts";

describe("serviceStaffStep path and method normalization", () => {
  it("strips query strings and fragments before matching specific review routes", () => {
    expect(serviceStaffStep("GET", "/review/member-invitations?limit=20")).toBe("ReadMemberInvitations");
    expect(serviceStaffStep("POST", "/review/member-invitations?app=love")).toBe("DecideMemberInvitation");
    expect(serviceStaffStep("GET", "/review/judged?limit=10")).toBe("ReadJudgedReviews");
    expect(serviceStaffStep("GET", "/review/judged/item-1/2?format=json")).toBe("ReadJudgedReviews");
    expect(serviceStaffStep("GET", "/postings?status=open#top")).toBe("ReadPostings");
  });

  it("normalizes trailing slashes and HTTP method casing/whitespace", () => {
    expect(serviceStaffStep("get", "/postings/")).toBe("ReadPostings");
    expect(serviceStaffStep("  get  ", "/review/member-invitations/")).toBe("ReadMemberInvitations");
    expect(serviceStaffStep("post", "/postings/")).toBe("SavePosting");
    expect(serviceStaffStep("", "/postings")).toBeUndefined();
    expect(serviceStaffStep("   ", "/postings")).toBeUndefined();
  });

  it("rejects traversal, empty/blank segments, encoded slashes, and malformed encoding", () => {
    expect(serviceStaffStep("POST", "/safety/home-help/..")).toBeUndefined();
    expect(serviceStaffStep("POST", "/safety/home-help/%2e%2e")).toBeUndefined();
    expect(serviceStaffStep("POST", "/signals/a//b")).toBeUndefined();
    expect(serviceStaffStep("POST", "/review/..")).toBeUndefined();
    expect(serviceStaffStep("POST", "/review/%2e")).toBeUndefined();
    expect(serviceStaffStep("POST", "/review/abc%2fdef")).toBeUndefined();
    expect(serviceStaffStep("POST", "/review/%E0%A4%A")).toBeUndefined();
    expect(serviceStaffStep("POST", "/review/   ")).toBeUndefined();
    expect(serviceStaffStep("GET", "/postings\x00")).toBeUndefined();
  });
});
