import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type VideoList = {
  data: Array<{ id: string; title: string | null; folder_id: string | null }>;
  has_more: boolean;
  next_token: string | null;
};

describe("HeyGen videos list", () => {
  let mock: MockServicesServer;
  let ids: string[] = [];
  const headers = {
    "content-type": "application/json",
    "x-mock-session": "heygen-videos-list",
  };

  async function list(query = ""): Promise<VideoList> {
    const res = await fetch(`${mock.url}/ops/heygen/v3/videos${query}`, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as VideoList;
  }

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
    const videos = [
      { title: "Alpha Launch", folder_id: "folder_a" },
      { title: "Beta Launch", folder_id: "folder_b" },
      { title: "Alpha Recap", folder_id: "folder_a" },
    ];
    for (const video of videos) {
      const res = await fetch(`${mock.url}/ops/heygen/v3/videos`, {
        method: "POST",
        headers,
        body: JSON.stringify(video),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { video_id: string } };
      ids.push(body.data.video_id);
    }
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("lists created videos", async () => {
    const body = await list();
    expect(body.data.map((video) => video.id)).toEqual([...ids].reverse());
    expect(body.has_more).toBe(false);
    expect(body.next_token).toBeNull();
  });

  it("honors limit and token pagination", async () => {
    const first = await list("?limit=2");
    expect(first.data).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(first.next_token).toBe(first.data[1]!.id);
    const second = await list(`?limit=2&token=${first.next_token}`);
    expect(second.data).toHaveLength(1);
    expect(second.has_more).toBe(false);
    expect(second.next_token).toBeNull();
    expect([...first.data, ...second.data].map((video) => video.id)).toEqual(
      [...ids].reverse(),
    );
  });

  it("filters by title substring and folder_id", async () => {
    const alpha = await list("?title=Alpha");
    expect(alpha.data.map((video) => video.id)).toEqual([ids[2], ids[0]]);
    const folderB = await list("?folder_id=folder_b");
    expect(folderB.data.map((video) => video.id)).toEqual([ids[1]]);
    expect(folderB.data[0]!.title).toBe("Beta Launch");
    const recap = await list("?title=Recap&folder_id=folder_a");
    expect(recap.data.map((video) => video.id)).toEqual([ids[2]]);
  });
});
