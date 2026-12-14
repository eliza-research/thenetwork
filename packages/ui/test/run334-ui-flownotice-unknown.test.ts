import { describe, expect, test } from "vitest";
import { FlowNotice } from "../src/components/FlowNotice.tsx";

describe("ui-flownotice-unknown", () => {
  test("ui-flownotice-unknown", () => {
    expect(FlowNotice({ notice: "SomethingElse" as never })).toBeNull();
    expect(FlowNotice({ notice: "ApiUnreachable" })).not.toBeNull(); expect(FlowNotice({ notice: "NoNotice" })).toBeNull();
  });
});
