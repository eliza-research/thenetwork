import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-lookingfor-intent-id", () => {
  test("mcp-lookingfor-intent-id", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"intent_id": "INT-DPJKAAMBLCNE"});
    const result = checkArgs("pause_looking_for", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref).toBe("INT-DPJKAAMBLCNE");
    expect("intent_id" in input).toBe(true);
    expect("ref" in input).toBe(false);
    expect(checkArgs("my_photos", {"intent_id": "INT-DPJKAAMBLCNE"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("pause_looking_for", {"intent_id": "bogus_alias_value", "ref": "INT-DPJKAAMBLCNE"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.ref).toBe("INT-DPJKAAMBLCNE");
  });
});
