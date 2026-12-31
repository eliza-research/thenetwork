import { describe, expect, test } from "vitest";
import { DEV_PG_PORT, isLocalDevDatabaseUrl } from "../dev-pg.ts";

describe("isLocalDevDatabaseUrl", () => {
  test("the dev cluster URL passes", () => {
    expect(isLocalDevDatabaseUrl(`postgres://dev@localhost:${DEV_PG_PORT}/network`)).toBe(true);
    expect(isLocalDevDatabaseUrl(`postgres://dev@127.0.0.1:${DEV_PG_PORT}/network`)).toBe(true);
    expect(isLocalDevDatabaseUrl(`postgres://dev@[::1]:${DEV_PG_PORT}/network`)).toBe(true);
  });

  test("a remote host does not pass by carrying the dev address in its path or query", () => {
    expect(isLocalDevDatabaseUrl(`postgres://dev@evil.example/@localhost:${DEV_PG_PORT}/network`)).toBe(false);
    expect(isLocalDevDatabaseUrl(`postgres://dev@evil.example/network?x=@localhost:${DEV_PG_PORT}/`)).toBe(false);
    expect(isLocalDevDatabaseUrl(`postgres://dev@localhost.evil.example:${DEV_PG_PORT}/network`)).toBe(false);
  });

  test("another local port or a malformed URL does not pass", () => {
    expect(isLocalDevDatabaseUrl(`postgres://dev@localhost:${DEV_PG_PORT + 1}/network`)).toBe(false);
    expect(isLocalDevDatabaseUrl("postgres://dev@localhost/network")).toBe(false);
    expect(isLocalDevDatabaseUrl("not a url")).toBe(false);
  });
});
