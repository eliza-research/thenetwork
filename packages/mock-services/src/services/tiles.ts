/**
 * Deterministic Offline Map Tile Twin (OpenStreetMap PNG tile server).
 *
 * Serves valid CRC32 + zlib-deflated 256x256 PNG tiles for Observatory Leaflet maps
 * in Simulation Mode so browser sessions make zero external requests to `tile.openstreetmap.org`.
 */
import { createPngFixture } from "../../../../tools/vibestack/vibestack/emulate/fixtures.ts";
import type { ServiceContext, ServiceResult } from "../http-helpers.ts";

let cachedTilePng: Uint8Array | null = null;

function tilePngBytes(): Uint8Array {
  if (!cachedTilePng) {
    cachedTilePng = createPngFixture({ width: 256, height: 256, rgba: [20, 24, 34, 255] });
  }
  return cachedTilePng;
}

const TILE_PATH_RE = /^\/(?:_mock\/)?tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/;

export function handleTilesRequest(
  _ctx: ServiceContext,
  req: Request,
  url: URL,
): ServiceResult | null {
  const m = TILE_PATH_RE.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return {
      service: "tiles",
      response: new Response("Method Not Allowed", { status: 405 }),
    };
  }
  const png = tilePngBytes();
  return {
    service: "tiles",
    response: new Response(req.method === "HEAD" ? null : new Uint8Array(png), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(png.byteLength),
        "cache-control": "public, max-age=3600",
        "access-control-allow-origin": "*",
      },
    }),
    requestSummary: { z: Number(m[1]), x: Number(m[2]), y: Number(m[3]) },
    responseSummary: { bytes: png.byteLength },
  };
}
