import { expect, test } from "vitest";
import { runArm } from "../src/apps/love/packEval.ts";

test.each(["randm", "constructor", "toString", ""])(
  "runArm refuses the unknown $baseline selection %j",
  async baseline => {
    await expect(runArm("variant", [1], 1, 2, { $baseline: baseline })).rejects.toThrow(/unknown baseline/);
  },
);
