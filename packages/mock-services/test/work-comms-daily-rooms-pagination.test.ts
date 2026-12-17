import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type RoomList = {
  total_count: number;
  data: Array<{ id: string; name: string }>;
};

describe("Daily rooms list pagination", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function createRooms(session: string): Promise<Record<string, string>> {
    const ids: Record<string, string> = {};
    for (const name of ["alpha", "beta", "gamma"]) {
      const res = await fetch(`${server.url}/work-comms/v1/rooms`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-mock-session": session },
        body: JSON.stringify({ name: `${session}-${name}` }),
      });
      expect(res.status).toBe(200);
      const room = (await res.json()) as { id: string; name: string };
      ids[name] = room.id;
    }
    return ids;
  }

  async function listRooms(session: string, query: string): Promise<RoomList> {
    const res = await fetch(`${server.url}/work-comms/v1/rooms${query}`, {
      headers: { "x-mock-session": session },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as RoomList;
  }

  function names(session: string, list: RoomList): string[] {
    return list.data.map((room) => room.name.replace(`${session}-`, ""));
  }

  test("lists rooms newest first without pagination arguments", async () => {
    const session = "daily-rooms-order";
    await createRooms(session);
    const list = await listRooms(session, "");
    expect(names(session, list)).toEqual(["gamma", "beta", "alpha"]);
    expect(list.total_count).toBe(3);
  });

  test("limit sets the page size", async () => {
    const session = "daily-rooms-limit";
    await createRooms(session);
    const list = await listRooms(session, "?limit=2");
    expect(names(session, list)).toEqual(["gamma", "beta"]);
    expect(list.total_count).toBe(3);
  });

  test("starting_after fetches the next page", async () => {
    const session = "daily-rooms-after";
    const ids = await createRooms(session);
    const list = await listRooms(session, `?limit=2&starting_after=${ids.beta}`);
    expect(names(session, list)).toEqual(["alpha"]);
    expect(list.total_count).toBe(3);
  });

  test("ending_before fetches the previous page", async () => {
    const session = "daily-rooms-before";
    const ids = await createRooms(session);
    const list = await listRooms(session, `?limit=2&ending_before=${ids.alpha}`);
    expect(names(session, list)).toEqual(["gamma", "beta"]);
  });

  test("ending_before OLDEST fetches the oldest page", async () => {
    const session = "daily-rooms-oldest";
    await createRooms(session);
    const list = await listRooms(session, "?limit=2&ending_before=OLDEST");
    expect(names(session, list)).toEqual(["beta", "alpha"]);
  });

  test("an unknown cursor falls back to the first page", async () => {
    const session = "daily-rooms-unknown";
    await createRooms(session);
    const list = await listRooms(session, "?limit=2&starting_after=drm_nope");
    expect(names(session, list)).toEqual(["gamma", "beta"]);
  });
});
