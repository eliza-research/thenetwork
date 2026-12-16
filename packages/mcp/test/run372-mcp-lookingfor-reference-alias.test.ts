import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-lookingfor-reference-alias", () => {
  test("mcp-lookingfor-reference-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("pause_looking_for", { reference: "INT-DPJKAAMBLCNE" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref).toBe("INT-DPJKAAMBLCNE");
    const args = Object.freeze({ reference: "INT-DPJKAAMBLCNE" });
    const frozen = checkArgs("pause_looking_for", args, ["slop"], host);
    expect(frozen.ok).toBe(true);
    expect(args.reference).toBe("INT-DPJKAAMBLCNE");
    expect("ref" in args).toBe(false);
  });
});
