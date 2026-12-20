import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { DataCell, DataTable } from "../src/components/console/DataTable.tsx";
import { TableRow } from "../src/components/Table.tsx";

describe("DataTable", () => {
  test("a whitespace caption and empty line show neither, and real rows still show", () => {
    const html = renderToStaticMarkup(
      <DataTable columns={[{ key: "name", label: "Name" }]} caption="   " empty="  ">
        <TableRow><DataCell>Alpha</DataCell></TableRow>
      </DataTable>,
    );
    expect(html).not.toContain("<caption");
    expect(html).toContain("Alpha");
    expect(html.split("<tr").length - 1).toBe(2);
  });

  test("a real caption and empty line still show", () => {
    const html = renderToStaticMarkup(
      <DataTable columns={[{ key: "name", label: "Name" }]} caption="Members" empty="Nothing logged." />,
    );
    expect(html).toContain("Members");
    expect(html).toContain("Nothing logged.");
  });
});
