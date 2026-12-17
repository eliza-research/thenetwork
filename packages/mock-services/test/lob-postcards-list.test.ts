import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

describe("lob postcards list", () => {
  let mock: Awaited<ReturnType<typeof startMockServices>>;
  const headers = { "content-type": "application/json", "x-mock-session": "lob-postcards-list" };
  const ids: string[] = [];

  const list = async (query: string) => {
    const res = await fetch(`${mock.url}/ops/lob/v1/postcards${query}`, { headers });
    expect(res.status).toBe(200);
    return res.json() as Promise<any>;
  };

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    for (const body of [
      { size: "4x6", mail_type: "usps_first_class" },
      { size: "6x9", mail_type: "usps_first_class" },
      { size: "4x6", mail_type: "usps_standard" },
    ]) {
      const res = await fetch(`${mock.url}/ops/lob/v1/postcards`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      ids.push(((await res.json()) as any).id);
  }
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  test("lists created postcards newest first", async () => {
    const body = await list("");
    expect(body.object).toBe("list");
    expect(body.data.map((item: any) => item.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(body.count).toBe(3);
    expect(body.next_url).toBeNull();
    expect(body.previous_url).toBeNull();
  });

  test("honors limit with after and before cursors", async () => {
    const first = await list("?limit=2");
    expect(first.data.map((item: any) => item.id)).toEqual([ids[2], ids[1]]);
    expect(first.next_url).toContain(`after=${ids[1]}`);
    const second = await list(`?limit=2&after=${ids[1]}`);
    expect(second.data.map((item: any) => item.id)).toEqual([ids[0]]);
    expect(second.previous_url).toContain(`before=${ids[0]}`);
    const back = await list(`?limit=2&before=${ids[0]}`);
    expect(back.data.map((item: any) => item.id)).toEqual([ids[2], ids[1]]);
  });

  test("filters by size and mail_type and can include total_count", async () => {
    const bySize = await list("?size=4x6");
    expect(bySize.data.map((item: any) => item.id)).toEqual([ids[2], ids[0]]);
    const byMailType = await list("?mail_type=usps_standard");
    expect(byMailType.data.map((item: any) => item.id)).toEqual([ids[2]]);
    const withTotal = await list("?limit=1&include%5B%5D=total_count");
    expect(withTotal.count).toBe(1);
    expect(withTotal.total_count).toBe(3);
  });
});
