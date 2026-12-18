import { describe, expect, test } from "vitest";
import { DataTable } from "../src/components/console/DataTable.tsx";

const texts = (node: unknown, out: string[] = []): string[] => {
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  const kids = (node as { props?: { children?: unknown } }).props?.children;
  for (const kid of Array.isArray(kids) ? kids : [kids]) texts(kid, out);
  return out;
};

const columns = [{ key: "name", label: "Name" }];

describe("DataTable", () => {
  test("the empty row does not show under real rows", () => {
    const el = DataTable({
      columns,
      empty: "Nothing logged.",
      children: (
        <tr>
          <td>Ada</td>
        </tr>
      ),
    });
    expect(texts(el)).toContain("Ada");
    expect(texts(el)).not.toContain("Nothing logged.");
  });

  test("the empty row still fills a table with no rows", () => {
    expect(texts(DataTable({ columns, empty: "Nothing logged." }))).toContain("Nothing logged.");
    expect(texts(DataTable({ columns, empty: "Nothing logged.", children: false }))).toContain("Nothing logged.");
    expect(texts(DataTable({ columns, empty: "Nothing logged.", children: [null, undefined] }))).toContain("Nothing logged.");
  });
});
