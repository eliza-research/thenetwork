import { describe, expect, test } from "vitest";
import { TableHead } from "../src/components/Table.tsx";

describe("ui-tablehead-unknown-scope", () => {
  test("ui-tablehead-unknown-scope", () => {
    { expect(TableHead({ scope: "banana" as never, children: "Name" }).props.scope).toBe("col"); }
    { expect(TableHead({ scope: "row", children: "Name" }).props.scope).toBe("row"); expect(TableHead({ children: "Name" }).props.scope).toBe("col"); }
  });
});
