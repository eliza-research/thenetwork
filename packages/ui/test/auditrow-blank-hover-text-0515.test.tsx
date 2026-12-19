import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { ReactNode } from "react";
import { AuditRow } from "../src/components/console/AuditRow.tsx";

const base = { at: "09:00", actor: "staff-1", action: "read", ok: true };
const row = (node: ReactNode) =>
  renderToStaticMarkup(
    <table>
      <tbody>{node}</tbody>
    </table>,
  );

describe("AuditRow", () => {
  test("blank hover text renders no title attributes", () => {
    const html = row(<AuditRow {...base} roles="   " detail="   " detailTitle="   " />);
    expect(html).not.toContain("title=");
  });
  test("real hover text still shows, trimmed", () => {
    const html = row(<AuditRow {...base} roles=" admin " detail=" allowed " detailTitle=" code 200 " />);
    expect(html).toContain('title="admin"');
    expect(html).toContain('title="code 200"');
    expect(html).toContain("allowed");
  });
});
