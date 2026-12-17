import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("heygen avatars list", () => {
  let mock: MockServicesServer;
  const headers = { "x-mock-session": "heygen-avatars-list", "content-type": "application/json" };

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function listAvatars() {
    const res = await fetch(`${mock.url}/ops/heygen/v2/avatars`, { headers });
    const body = (await res.json()) as any;
    return { res, body };
  }

  it("lists avatars usable for video generation", async () => {
    const { res, body } = await listAvatars();
    expect(res.status).toBe(200);
    expect(body.error).toBeNull();
    const avatars = body.data.avatars;
    expect(avatars.length).toBeGreaterThan(0);
    expect(body.data.talking_photos).toEqual([]);
    const ids = avatars.map((a: any) => a.avatar_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const avatar of avatars) {
      expect(avatar.avatar_name).toBeTruthy();
      expect(avatar.gender).toBeTruthy();
      expect(avatar.preview_video_url).toMatch(/\.mp4$/);
      expect(avatar.premium).toBe(false);
      expect(avatar.type).toBe("public");
    }
  });

  it("returns the same avatar ids on repeat calls", async () => {
    const first = await listAvatars();
    const second = await listAvatars();
    expect(second.body.data.avatars.map((a: any) => a.avatar_id)).toEqual(
      first.body.data.avatars.map((a: any) => a.avatar_id),
    );
  });

  it("generates a video with the first listed avatar", async () => {
    const { body } = await listAvatars();
    const avatarId = body.data.avatars[0].avatar_id;
    const gen = await fetch(`${mock.url}/ops/heygen/v2/video/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        video_inputs: [
          {
            character: { type: "avatar", avatar_id: avatarId },
            voice: { type: "text", input_text: "hello", voice_id: "voice-1" },
          },
        ],
        dimension: { width: 1280, height: 720 },
      }),
    });
    expect(gen.status).toBe(200);
    const genBody = (await gen.json()) as any;
    const videoId = genBody.data.video_id;
    expect(videoId).toBeTruthy();
    const status = await fetch(`${mock.url}/ops/heygen/v1/video_status.get?video_id=${videoId}`, { headers });
    expect(status.status).toBe(200);
    const statusBody = (await status.json()) as any;
    expect(statusBody.data.status).toBe("completed");
  });
});
