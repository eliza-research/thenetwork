import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DataTable } from "../src/components/console/DataTable.tsx";

it("shows a repeated column key only once", () => {
  const html = renderToStaticMarkup(
    <DataTable columns={[{ key: "app", label: "App" }, { key: "app", label: "App" }, { key: "members", label: "Members" }]} />,
  );
  expect(html.match(/>App</g)).toHaveLength(1);
  expect(html.match(/>Members</g)).toHaveLength(1);
});
it("keeps distinct columns in order", () => {
  const html = renderToStaticMarkup(<DataTable columns={[{ key: "members", label: "Members" }, { key: "app", label: "App" }]} />);
  expect(html.indexOf("Members")).toBeLessThan(html.indexOf("App"));
});
