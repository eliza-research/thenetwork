import { describe, expect, test } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

describe("ui-cohort-retention-nan", () => {
  test("ui-cohort-retention-nan", () => {
    const rows = [{ key: "jan", label: "Jan", size: 20, retention: [Number.NaN] }]; expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows }))).toContain("0%"); expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows }))).not.toContain("NaN");
    const rows2 = [{ key: "jan", label: "Jan", size: 20, retention: [0.5] }]; expect(JSON.stringify(CohortMatrix({ columns: ["D1"], rows: rows2 }))).toContain("50%");
  });
});
