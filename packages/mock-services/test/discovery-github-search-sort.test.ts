import { afterEach, describe, expect, test } from "vitest";

import {
  startMockServices,
  type MockServicesServer,
} from "../src/index.ts";

const servers: MockServicesServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
});

async function search(params: string) {
  const server = await startMockServices({
    seed: 101,
    startMs: Date.UTC(2026, 10, 18, 15, 0, 0),
  });
  servers.push(server);
  const q = encodeURIComponent("location:NYC followers:>25");
  const res = await fetch(
    `${server.url}/discovery/github/search/users?q=${q}&${params}`,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    total_count: number;
    items: Array<{ login: string }>;
  };
}

function logins(body: { items: Array<{ login: string }> }): string[] {
  return body.items.map((item) => item.login);
}

describe("github user search twin sort and order", () => {
  test("sort=followers orders descending by default and ascending with order=asc", async () => {
    const desc = await search("sort=followers");
    expect(desc.total_count).toBe(8);
    expect(logins(desc)).toEqual([
      "maya_ts_nyc",
      "devon_rust_nyc",
      "nyc_ml_6",
      "nyc_design_5",
      "nyc_infra_4",
      "nyc_fullstack_3",
      "nyc_ai_2",
      "nyc_systems_1",
    ]);
    const asc = await search("sort=followers&order=asc");
    expect(asc.total_count).toBe(8);
    expect(logins(asc)).toEqual([
      "nyc_systems_1",
      "nyc_ai_2",
      "nyc_fullstack_3",
      "nyc_infra_4",
      "nyc_design_5",
      "nyc_ml_6",
      "devon_rust_nyc",
      "maya_ts_nyc",
    ]);
  });

  test("sort=repositories orders by public repos and sorting applies before paging", async () => {
    const repos = await search("sort=repositories&order=desc");
    expect(logins(repos)).toEqual([
      "nyc_ml_6",
      "nyc_design_5",
      "maya_ts_nyc",
      "nyc_infra_4",
      "nyc_fullstack_3",
      "devon_rust_nyc",
      "nyc_ai_2",
      "nyc_systems_1",
    ]);
    const page = await search("sort=followers&order=asc&per_page=2");
    expect(logins(page)).toEqual(["nyc_systems_1", "nyc_ai_2"]);
  });

  test("order without sort keeps the default roster order", async () => {
    const body = await search("order=asc");
    expect(body.total_count).toBe(8);
    expect(logins(body)).toEqual([
      "maya_ts_nyc",
      "devon_rust_nyc",
      "nyc_systems_1",
      "nyc_ai_2",
      "nyc_fullstack_3",
      "nyc_infra_4",
      "nyc_design_5",
      "nyc_ml_6",
    ]);
  });
});
