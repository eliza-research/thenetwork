import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.ts";

type MockServices = Awaited<ReturnType<typeof startMockServices>>;

type Citizen = {
  citizenId: string;
  identities: { email: string; emailStatus: string; phoneLineType: string };
};

type CitizensResponse = {
  ok?: boolean;
  error?: string;
  citizen?: Citizen;
  citizens?: Citizen[];
};

const servers: MockServices[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop()));
  servers.length = 0;
});

async function startServer(): Promise<MockServices> {
  const mock = await startMockServices({ seed: 42 });
  servers.push(mock);
  return mock;
}

function citizensUrl(mock: MockServices): string {
  const base = mock.url.endsWith("/") ? mock.url : `${mock.url}/`;
  return `${base}__control/citizens`;
}

async function createCitizen(mock: MockServices, body: Record<string, unknown>) {
  const response = await fetch(citizensUrl(mock), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as CitizensResponse;
  return { status: response.status, json };
}

async function listCitizens(mock: MockServices, query: string): Promise<Citizen[]> {
  const response = await fetch(`${citizensUrl(mock)}?q=${encodeURIComponent(query)}`);
  assert.equal(response.status, 200);
  const json = (await response.json()) as CitizensResponse;
  return json.citizens ?? [];
}

describe("POST /__control/citizens enum validation", () => {
  it("rejects an unknown emailStatus and does not create the citizen", async () => {
    const mock = await startServer();
    const { status, json } = await createCitizen(mock, {
      citizenId: "cit_enum_banana",
      email: "banana-enum@example.com",
      emailStatus: "banana",
    });
    assert.equal(status, 400);
    assert.equal(json.ok, false);
    assert.equal(json.error, "invalid_email_status");
    assert.deepEqual(await listCitizens(mock, "cit_enum_banana"), []);
  });

  it("rejects an unknown phoneLineType and does not create the citizen", async () => {
    const mock = await startServer();
    const { status, json } = await createCitizen(mock, {
      citizenId: "cit_enum_satellite",
      email: "satellite-enum@example.com",
      phoneLineType: "satellite",
    });
    assert.equal(status, 400);
    assert.equal(json.ok, false);
    assert.equal(json.error, "invalid_phone_line_type");
    assert.deepEqual(await listCitizens(mock, "cit_enum_satellite"), []);
  });

  it("accepts every documented enum value and normalizes case and whitespace", async () => {
    const mock = await startServer();
    const emailStatuses = ["verified", "catch_all", "invalid", "bounce", "unavailable"];
    for (const emailStatus of emailStatuses) {
      const { status, json } = await createCitizen(mock, {
        citizenId: `cit_enum_email_${emailStatus}`,
        email: `enum-${emailStatus}@example.com`,
        emailStatus,
      });
      assert.equal(status, 201, emailStatus);
      assert.equal(json.citizen?.identities.emailStatus, emailStatus);
    }
    const phoneLineTypes = ["mobile", "voip", "landline"];
    for (const phoneLineType of phoneLineTypes) {
      const { status, json } = await createCitizen(mock, {
        citizenId: `cit_enum_phone_${phoneLineType}`,
        email: `enum-${phoneLineType}@example.com`,
        phoneLineType,
      });
      assert.equal(status, 201, phoneLineType);
      assert.equal(json.citizen?.identities.phoneLineType, phoneLineType);
    }
    const normalized = await createCitizen(mock, {
      citizenId: "cit_enum_normalized",
      email: "enum-normalized@example.com",
      emailStatus: " Verified ",
      phoneLineType: "VOIP",
    });
    assert.equal(normalized.status, 201);
    assert.equal(normalized.json.citizen?.identities.emailStatus, "verified");
    assert.equal(normalized.json.citizen?.identities.phoneLineType, "voip");
  });

  it("keeps the previous defaults when the enum values are omitted", async () => {
    const mock = await startServer();
    const { status, json } = await createCitizen(mock, {
      citizenId: "cit_enum_defaults",
      email: "enum-defaults@example.com",
    });
    assert.equal(status, 201);
    assert.equal(json.citizen?.identities.emailStatus, "verified");
    assert.equal(json.citizen?.identities.phoneLineType, "mobile");
  });
});
