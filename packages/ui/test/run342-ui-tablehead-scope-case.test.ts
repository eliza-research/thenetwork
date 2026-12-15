import { describe, expect, test } from "vitest";
import { TableHead } from "../src/components/Table.tsx";

describe("ui-tablehead-scope-case", () => {
  test("ui-tablehead-scope-case", () => {
    { expect(JSON.stringify(TableHead({ scope: " ROW " as never, children: "Name" }))).toContain("\"scope\":\"row\""); expect(JSON.stringify(TableHead({ scope: "bogus" as never, children: "Name" }))).toContain("\"scope\":\"col\""); }
    { expect(JSON.stringify(TableHead({ children: "Name" }))).toContain("\"scope\":\"col\""); }
  });
});
