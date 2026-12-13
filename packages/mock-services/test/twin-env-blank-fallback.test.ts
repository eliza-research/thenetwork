import { describe, expect, it } from "vitest";
import { buildMockServicesEnv } from "../src/twin-env.ts";
describe("buildMockServicesEnv blank options", () => {
  it("blank endpoints and secrets use the defaults, padded base is trimmed", () => {
    const env = buildMockServicesEnv({ baseUrl: " http://127.0.0.1:4900/ ", r2Endpoint: " ", cloudOrigin: "", serviceSecret: " " });
    expect(env.MOCK_SERVICES_URL).toBe("http://127.0.0.1:4900");
    expect(env.S3_ENDPOINT).toBe("http://127.0.0.1:4900/s3");
    expect(env.NETWORK_CLOUD_AUTH_API_ORIGIN).toBe("http://127.0.0.1:4900");
    expect(env.SERVICE_TURN_SECRET.length).toBeGreaterThan(0);
  });
});
