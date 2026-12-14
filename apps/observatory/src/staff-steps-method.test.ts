import { describe, expect, it } from "vitest";
import { serviceStaffStep } from "./staffSteps.ts";
describe("serviceStaffStep method", () => {
  it("reads the method case-insensitively and refuses other methods", () => {
    expect(serviceStaffStep("GET", "/postings")).toBe("ReadPostings");
    expect(serviceStaffStep("get", "/postings")).toBe("ReadPostings");
    expect(serviceStaffStep("post", "/postings")).toBe("SavePosting");
    expect(serviceStaffStep("DELETE", "/postings/abc/close")).toBeUndefined();
  });
});
