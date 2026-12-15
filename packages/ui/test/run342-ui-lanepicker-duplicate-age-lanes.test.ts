import { describe, expect, test } from "vitest";
import { filterLanesForAge } from "../src/components/LanePicker.tsx";

describe("ui-lanepicker-duplicate-age-lanes", () => {
  test("ui-lanepicker-duplicate-age-lanes", () => {
    { expect(filterLanesForAge(["friendship", "friendship", "bogus" as never], 30)).toEqual(["friendship"]); }
    { expect(filterLanesForAge(["dating", "friendship"], 16)).toEqual(["friendship"]); }
    { expect(filterLanesForAge(["toString", "constructor", "__proto__"] as never, 30)).toEqual([]); }
  });
});
