import { describe, expect, it } from "vitest";
import { parseTomlStringArray } from "../../util.ts";

describe("parseTomlStringArray", () => {
  it("keeps a # inside a quoted member instead of reading it as a comment", () => {
    const toml = '[workspace]\nmembers = ["crates/a#b", "crates/plain"] # the workspace\n';
    expect(parseTomlStringArray(toml, /^\[workspace\]$/, "members")).toEqual(["crates/a#b", "crates/plain"]);
  });

  it("still strips a real comment and reads a multi-line array", () => {
    const toml = "[workspace] # comment\nmembers = [\n  'crates/one', # first\n  \"crates/two\",\n]\n";
    expect(parseTomlStringArray(toml, /^\[workspace\]$/, "members")).toEqual(["crates/one", "crates/two"]);
  });
});
