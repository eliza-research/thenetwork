import { describe, expect, test } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

describe("ui-cohort-minsize-nan", () => {
  test("ui-cohort-minsize-nan", () => {
    const rows = [{ key: "jan", label: "Jan", size: 2, retention: [0.5] }]; expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows, minCohortSize: Number.NaN }))).toContain("<5"); expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows, minCohortSize: 0 }))).toContain("<5");
    const rows2 = [{ key: "jan", label: "Jan", size: 20, retention: [0.5] }]; expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows: rows2 }))).toContain("50%");
  });
});
