import { describe, expect, test } from "vitest";
import { SubjectLink } from "../src/components/console/SubjectLink.tsx";

describe("ui-subjectlink-blank-children", () => {
  test("ui-subjectlink-blank-children", () => {
    { expect(SubjectLink({ subject: "MemberSubject", onOpen: () => {}, children: "   " })).toBeNull(); expect(SubjectLink({ subject: "MemberSubject", onOpen: () => {}, children: " ", "aria-label": "  " })).toBeNull(); }
    { expect(SubjectLink({ subject: "MemberSubject", onOpen: () => {}, children: "Maya" })).not.toBeNull(); }
  });
});
