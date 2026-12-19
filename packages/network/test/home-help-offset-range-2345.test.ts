import { describe, expect, test } from "vitest";
import { boundedHomeHelpCommand } from "../service/bounded-home-help-intake.ts";

const submit = (offset: string) => boundedHomeHelpCommand(
  `SUBMIT HOME HELP | move furniture | Williamsburg | 2026-12-20T10:00${offset} | 2026-12-20T12:00${offset} | 60 | no suitable service`,
);

describe("boundedHomeHelpCommand offset range", () => {
  test("an offset beyond every real timezone is invalid, on either side", () => {
    expect(submit("-13:00")).toEqual({ kind: "invalid" });
    expect(submit("-12:01")).toEqual({ kind: "invalid" });
    expect(submit("+14:01")).toEqual({ kind: "invalid" });
  });

  test("the extreme real offsets still read as stated times", () => {
    expect(submit("-12:00")).toMatchObject({ kind: "submit" });
    expect(submit("+14:00")).toMatchObject({ kind: "submit" });
    expect(submit("-05:00")).toMatchObject({ kind: "submit" });
  });
});
