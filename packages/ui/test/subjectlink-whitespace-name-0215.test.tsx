import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SubjectLink } from "../src/components/console/SubjectLink.tsx";

describe("SubjectLink", () => {
  test("a whitespace-only name shows nothing", () => {
    expect(renderToStaticMarkup(<SubjectLink subject="MemberSubject" onOpen={() => {}}>   </SubjectLink>)).toBe("");
    expect(renderToStaticMarkup(<SubjectLink subject="MemberSubject" onOpen={() => {}} aria-label="  " />)).toBe("");
  });

  test("a real name still opens the subject", () => {
    const html = renderToStaticMarkup(
      <SubjectLink subject="MemberSubject" onOpen={() => {}}>
        Maya
      </SubjectLink>,
    );
    expect(html).toContain("<button");
    expect(html).toContain("Maya");
  });
});
