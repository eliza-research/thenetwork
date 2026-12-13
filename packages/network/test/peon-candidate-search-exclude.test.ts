import { describe, expect, test } from "vitest";
import { peonCompanyKey } from "../../engine/src/packs/business/schema.ts";
import { peonSearchCommand } from "../service/peon-candidate-search.ts";

describe("peon candidate search: excluded company names with combining marks", () => {
  test("Devanagari and Thai employer names are accepted and keyed like the employer side", () => {
    for (const company of ["किताब", "บริษัท", "삼성전자"]) {
      const command = peonSearchCommand(
        `PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=4; exclude ${company}`,
      );
      expect(command?.kind).toBe("draft");
      expect(command?.kind === "draft" ? command.terms?.exclude : undefined).toEqual([peonCompanyKey(company)]);
      expect(peonCompanyKey(company)).not.toBe("");
    }
  });
});
