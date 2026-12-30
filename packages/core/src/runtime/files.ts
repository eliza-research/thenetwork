import { openAsBlob, statSync } from "node:fs";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { nodeReadable } from "./streams.ts";
import { fileURLToPath } from "node:url";

type Path = string | URL;
const mime = new Map([
  [".css", "text/css"], [".html", "text/html"], [".js", "text/javascript"],
  [".json", "application/json"], [".md", "text/markdown"], [".png", "image/png"],
  [".svg", "image/svg+xml"], [".txt", "text/plain"], [".woff2", "font/woff2"],
]);

export function fileAt(path: Path) {
  const local = path instanceof URL ? fileURLToPath(path) : path;
  const type = mime.get(extname(local).toLowerCase()) ?? "application/octet-stream";
  return {
    get size() {
      try { return statSync(local).size; } catch { return 0; }
    },
    type,
    text: () => readFile(local, "utf8"),
    bytes: () => readFile(local),
    async arrayBuffer() {
      const bytes = await readFile(local);
      return Uint8Array.from(bytes).buffer;
    },
    async json() { return JSON.parse(await readFile(local, "utf8")); },
    async exists() { return access(local).then(() => true, () => false); },
    blob: () => openAsBlob(local, { type }),
  };
}

type Data = string | ArrayBuffer | ArrayBufferView | Blob | Response | ReturnType<typeof fileAt> | ReadableStream<Uint8Array>;

export async function writePath(path: Path, value: Data): Promise<void> {
  const local = path instanceof URL ? fileURLToPath(path) : path;
  await mkdir(dirname(local), { recursive: true });
  // Write beside the destination and rename over it, so a source that fails
  // mid-write leaves the previous file intact instead of a truncated one.
  const temp = join(dirname(local), `.${basename(local)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    if (typeof value === "string") await writeFile(temp, value);
    else if (value instanceof ArrayBuffer) await writeFile(temp, new Uint8Array(value));
    else if (ArrayBuffer.isView(value)) await writeFile(temp, new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    else {
      const stream = value instanceof Response ? value.body
        : value instanceof Blob ? value.stream()
          : "blob" in value ? (await value.blob()).stream() : value;
      if (stream) await pipeline(nodeReadable(stream), createWriteStream(temp));
      else await writeFile(temp, "");
    }
    await rename(temp, local);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
