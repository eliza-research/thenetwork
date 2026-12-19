import { describe, expect, test } from "vitest";
import { SubjectLink } from "../src/components/console/SubjectLink.tsx";

const link = (props: Record<string, unknown>) =>
  SubjectLink({ subject: "MemberSubject", onOpen: () => undefined, ...props } as Parameters<typeof SubjectLink>[0]);

describe("SubjectLink without a readable name", () => {
  test("blank children and blank aria names show nothing", () => {
    expect(link({ children: "   " })).toBeNull();
    expect(link({ children: [" ", null, false] })).toBeNull();
    expect(link({ children: " ", "aria-label": "  " })).toBeNull();
    expect(link({ "aria-labelledby": " " })).toBeNull();
  });

  test("a readable name still shows the link", () => {
    expect(link({ children: "Maya" })).not.toBeNull();
    expect(link({ children: [" ", "Maya"] })).not.toBeNull();
    expect(link({ children: 0 })).not.toBeNull();
    expect(link({ "aria-label": "Maya" })).not.toBeNull();
    expect(link({ "aria-labelledby": "member-name" })).not.toBeNull();
  });
});
