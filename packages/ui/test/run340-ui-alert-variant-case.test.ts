import { describe, expect, test } from "vitest";
import { Alert } from "../src/components/Alert.tsx";

describe("ui-alert-variant-case", () => {
  test("ui-alert-variant-case", () => {
    expect(JSON.stringify(Alert({ variant: " Warn " as never, children: "Careful" }))).toContain("\"alert\""); expect(JSON.stringify(Alert({ variant: "DESTRUCTIVE" as never, children: "Gone" }))).toContain("border-destructive");
    expect(JSON.stringify(Alert({ variant: "ok", children: "Done" }))).toContain("\"status\"");
  });
});
