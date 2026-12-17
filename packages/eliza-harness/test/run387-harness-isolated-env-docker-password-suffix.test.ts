import { describe, expect, test } from "vitest";
import { isolatedEnv } from "../src/checkout.ts";

describe("harness-isolated-env-docker-password-suffix", () => {
  test("harness-isolated-env-docker-password-suffix", () => {
    const env = isolatedEnv({ PATH: "/usr/bin", CRATEYARD_DOCKER_PASSWORD: "x", HARBORCRANE_DOCKER_PASSWORD: "x", CONTAINERROW_DOCKER_PASSWORD: "x", DOCKLEDGER_DOCKER_PASSWORD: "x", FREIGHTSHED_DOCKER_PASSWORD: "x" }); expect(env.CRATEYARD_DOCKER_PASSWORD).toBeUndefined(); expect(env.HARBORCRANE_DOCKER_PASSWORD).toBeUndefined(); expect(env.CONTAINERROW_DOCKER_PASSWORD).toBeUndefined(); expect(env.DOCKLEDGER_DOCKER_PASSWORD).toBeUndefined(); expect(env.FREIGHTSHED_DOCKER_PASSWORD).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin"); expect(env.CI).toBe("1"); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DOCKER_PASSWORD: "x" }).NEW_VENDOR_DOCKER_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", NEW_VENDOR_DOCKER_PASSWORDARY: "x" }).NEW_VENDOR_DOCKER_PASSWORDARY).toBe("x");
    expect(isolatedEnv({ PATH: "/usr/bin", DOCKER_PASSWORD: "x" }).DOCKER_PASSWORD).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", vendor_docker_password: "x" }).vendor_docker_password).toBeUndefined(); expect(isolatedEnv({ PATH: "/usr/bin", MYDOCKER_PASSWORD: "x" }).MYDOCKER_PASSWORD).toBe("x");
  });
});
