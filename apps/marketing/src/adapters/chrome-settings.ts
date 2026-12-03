import { spawn } from "node:child_process";
import { join } from "node:path";
import { findExecutable, spawnProcess } from "../../../../packages/core/src/runtime/process.ts";

const setupPages = {
  settings: "chrome://inspect/#remote-debugging",
  account: "https://mail.google.com/",
} as const;

export async function openLocalChromePage(page: keyof typeof setupPages): Promise<void> {
  const url = setupPages[page];
  const env = Object.fromEntries(
    ["HOME", "PATH", "USER", "LANG", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "TEMP", "TMP"]
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]),
  );
  if (process.platform === "darwin") {
    const child = spawnProcess(["/usr/bin/open", "-b", "com.google.Chrome", url], {
      env, stdout: "ignore", stderr: "ignore",
    });
    if (await child.exited !== 0) throw new Error("Chrome could not open the setup page.");
    return;
  }
  const candidates = process.platform === "win32"
    ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
        .flatMap(dir => dir ? [join(dir, "Google", "Chrome", "Application", "chrome.exe")] : [])
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
  const executable = candidates.map(findExecutable).find(Boolean);
  if (!executable) throw new Error("Chrome is unavailable.");
  const child = spawn(executable, [url], { env, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.unref();
}
