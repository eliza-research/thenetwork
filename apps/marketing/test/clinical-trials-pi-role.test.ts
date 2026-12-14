import { describe, expect, test } from "vitest";
import { parseClinicalTrialsPis } from "../src/discovery.ts";

const AT = "2026-12-14T00:00:00.000Z";

describe("parseClinicalTrialsPis overallOfficials role", () => {
  test("names the PRINCIPAL_INVESTIGATOR, not a leading STUDY_CHAIR", () => {
    const leads = parseClinicalTrialsPis(
      {
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: "NCT00000002", briefTitle: "Fictional pilot" },
              contactsLocationsModule: {
                overallOfficials: [
                  { name: "Dr. Chair Person", affiliation: "Chair Institute", role: "STUDY_CHAIR" },
                  { name: "Dr. Priya Investigator", affiliation: "Mount Sinai", role: "PRINCIPAL_INVESTIGATOR" },
                ],
              },
            },
          },
        ],
      },
      AT,
      "nyc",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]?.title).toBe("Dr. Priya Investigator (Mount Sinai)");
    expect(leads[0]?.contactHint).toBe("Dr. Priya Investigator");
  });

  test("a lone STUDY_DIRECTOR is not labelled the PI; responsibleParty wins", () => {
    const leads = parseClinicalTrialsPis(
      {
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: "NCT00000003", briefTitle: "Fictional pilot" },
              sponsorCollaboratorsModule: {
                responsibleParty: {
                  investigatorFullName: "Dr. Elena Vasquez",
                  investigatorAffiliation: "Mount Sinai",
                },
              },
              contactsLocationsModule: {
                overallOfficials: [
                  { name: "Dr. Director Person", affiliation: "Director Institute", role: "STUDY_DIRECTOR" },
                ],
              },
            },
          },
        ],
      },
      AT,
      "nyc",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]?.title).toBe("Dr. Elena Vasquez (Mount Sinai)");
    expect(leads[0]?.contactHint).toBe("Dr. Elena Vasquez");
  });

  test("role-less officials keep the legacy behavior", () => {
    const leads = parseClinicalTrialsPis(
      {
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: "NCT00000004", briefTitle: "Fictional pilot" },
              contactsLocationsModule: {
                overallOfficials: [{ name: "Dr. Legacy Official", affiliation: "Legacy Center" }],
              },
            },
          },
        ],
      },
      AT,
      "nyc",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]?.title).toBe("Dr. Legacy Official (Legacy Center)");
  });
});
