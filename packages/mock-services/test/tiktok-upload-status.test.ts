import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("tiktok publish status", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("keeps a file upload processing until the bytes arrive, and publishes a pulled URL at init", async () => {
    const post = async (path: string, body: Record<string, unknown>) =>
      (await (
        await fetch(`${mock.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json()) as { data: Record<string, unknown> };
    const status = async (publishId: string) =>
      (await post("/social/tiktok/v2/post/publish/status/fetch", { publish_id: publishId })).data.status;

    const upload = await post("/social/tiktok/v2/post/publish/video/init", {
      post_info: { title: "uploaded clip" },
      source_info: { source: "FILE_UPLOAD", video_size: 5, chunk_size: 5, total_chunk_count: 1 },
    });
    expect(await status(String(upload.data.publish_id))).toBe("PROCESSING_UPLOAD");
    const before = await post("/social/tiktok/v2/video/query", {
      filters: { video_ids: [upload.data.publish_id] },
    });
    expect(before.data.videos).toEqual([]);

    const put = await fetch(String(upload.data.upload_url), {
      method: "PUT",
      headers: { "content-type": "video/mp4" },
      body: new Uint8Array([0, 1, 2, 3, 4]),
    });
    expect(put.status).toBe(200);
    expect(await status(String(upload.data.publish_id))).toBe("PUBLISH_COMPLETE");

    const pulled = await post("/social/tiktok/v2/post/publish/video/init", {
      post_info: { title: "pulled clip" },
      source_info: { source: "PULL_FROM_URL", video_url: "https://ntwrk.party/clip.mp4" },
    });
    expect(await status(String(pulled.data.publish_id))).toBe("PUBLISH_COMPLETE");
  });
});
