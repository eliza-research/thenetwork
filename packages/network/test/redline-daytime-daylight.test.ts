import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'only meet during daylight' reads as a daytime-only red line", () => {
  test("during daylight reads as daytime-only", () => {
    expect(extractRedLineTags("i only meet during daylight")).toContain("daytime_only");
    expect(extractRedLineTags("daytime meetings only for me")).toContain("daytime_only");
    expect(extractRedLineTags("daytime only")).toContain("daytime_only");
  });
});
