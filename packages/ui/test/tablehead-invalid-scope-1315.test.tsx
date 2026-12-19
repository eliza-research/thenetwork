import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "../src/components/Table.tsx";

describe("TableHead", () => {
  test("an invalid scope falls back to col", () => {
    const html = renderToStaticMarkup(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope={"bogus" as "col"}>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody />
      </Table>,
    );
    expect(html).toContain('scope="col"');
    expect(html).not.toContain('scope="bogus"');
  });

  test("a row scope is kept", () => {
    const html = renderToStaticMarkup(
      <Table>
        <TableBody>
          <TableRow>
            <TableHead scope="row">Ada</TableHead>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(html).toContain('scope="row"');
  });
});
