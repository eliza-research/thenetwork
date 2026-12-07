import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lab } from "../src/lab.ts";
import { installDom } from "./dom.ts";

function installCanvasShim(window: Window) {
  const makeCtx = () =>
    new Proxy(function () {}, {
      get: (_t, p) => {
        if (p === "canvas") return window.document.createElement("canvas");
        if (p === "measureText") return () => ({ width: 0 });
        if (p === "getImageData") return () => ({ data: [] });
        if (p === "createLinearGradient" || p === "createRadialGradient" || p === "createPattern") return () => ({ addColorStop() {} });
        return (..._a: unknown[]) => undefined;
      },
      set: () => true,
      apply: () => undefined,
    });
  window.HTMLCanvasElement.prototype.getContext = (function () {
    return makeCtx() as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof window.HTMLCanvasElement.prototype.getContext;
}

describe("Observatory console bug fixes and injectable Lab clock", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves window.__OBS_TILE_URL__ across store sync and toggles tiles-dark by active theme", async () => {
    const window = new Window({ url: "http://127.0.0.1/" });
    (window as unknown as { __OBS_TILE_URL__?: string }).__OBS_TILE_URL__ = "http://127.0.0.1:9999/tiles/{z}/{x}/{y}.png";
    window.document.documentElement.classList.add("light");
    const restoreDom = installDom(window, {
      window,
      document: window.document,
      navigator: window.navigator,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    });
    installCanvasShim(window);

    try {
      const L = (await import("leaflet")).default;
      const tileLayerSpy = vi.spyOn(L, "tileLayer");
      const { store } = await import("../web/store.ts");
      const { MapView, resolveTileUrl, isDarkTheme } = await import("../web/map.ts");

      expect(resolveTileUrl("https://tile.example/{z}/{x}/{y}.png")).toBe("http://127.0.0.1:9999/tiles/{z}/{x}/{y}.png");
      // Also verify <meta name="observatory-tile-url"> fallback when __OBS_TILE_URL__ is unset
      const savedTileUrl = (window as unknown as { __OBS_TILE_URL__?: string }).__OBS_TILE_URL__;
      delete (window as unknown as { __OBS_TILE_URL__?: string }).__OBS_TILE_URL__;
      const meta = window.document.createElement("meta");
      meta.setAttribute("name", "observatory-tile-url");
      meta.setAttribute("content", "http://127.0.0.1:4900/tiles/{z}/{x}/{y}.png");
      window.document.head.append(meta);
      expect(resolveTileUrl("https://tile.example/{z}/{x}/{y}.png")).toBe("http://127.0.0.1:4900/tiles/{z}/{x}/{y}.png");
      meta.remove();
      (window as unknown as { __OBS_TILE_URL__?: string }).__OBS_TILE_URL__ = savedTileUrl;
      expect(isDarkTheme()).toBe(false);

      const el = window.document.createElement("div");
      Object.defineProperty(el, "clientWidth", { value: 960, configurable: true });
      Object.defineProperty(el, "clientHeight", { value: 660, configurable: true });
      window.document.body.append(el);

      store.env = { tileUrl: "https://server.example/{z}/{x}/{y}.png" } as never;
      const mapView = new MapView(el as unknown as HTMLElement);
      expect(tileLayerSpy).toHaveBeenCalledTimes(1);
      expect(tileLayerSpy.mock.calls[0]?.[0]).toBe("http://127.0.0.1:9999/tiles/{z}/{x}/{y}.png");
      expect(tileLayerSpy.mock.calls[0]?.[1]?.className).toBe("");

      (mapView as unknown as { sync: () => void }).sync();
      expect(tileLayerSpy).toHaveBeenCalledTimes(1);

      window.document.documentElement.classList.remove("light");
      window.document.documentElement.classList.add("dark");
      expect(isDarkTheme()).toBe(true);
      (mapView as unknown as { sync: () => void }).sync();
      const tileContainer = (mapView as unknown as { tileLayer: { getContainer: () => HTMLElement | undefined } }).tileLayer.getContainer();
      expect(tileContainer?.classList.contains("tiles-dark")).toBe(true);

      mapView.destroy();
    } finally {
      restoreDom();
      void window.happyDOM.close();
    }
  });

  it("gates CityOpsConsole by role and fetches only the active subtab endpoint", async () => {
    const window = new Window({ url: "http://127.0.0.1/" });
    const restoreDom = installDom(window, {
      window,
      document: window.document,
      navigator: window.navigator,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.append(container as never);
    const root: Root = createRoot(container);

    try {
      const { store } = await import("../web/store.ts");
      const { CityOpsConsole } = await import("../web/admin.tsx");

      const citiesSpy = vi.spyOn(store, "staffCities").mockResolvedValue({ status: 200, data: { ok: true, cities: [] } });
      const venuesSpy = vi.spyOn(store, "staffVenues").mockResolvedValue({ status: 200, data: { ok: true, venues: [] } });
      const eventsSpy = vi.spyOn(store, "staffExternalEvents").mockResolvedValue({ status: 200, data: { ok: true, events: [] } });

      store.mode = "real";
      store.selectedCity = "all";
      store.me = { id: "staff:analyst", roles: ["analyst"], grants: [{ role: "analyst", app: "ntwrk" }], via: "token", apps: ["ntwrk"] };

      act(() => {
        root.render(<CityOpsConsole />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toBe("");
      expect(citiesSpy).not.toHaveBeenCalled();
      expect(venuesSpy).not.toHaveBeenCalled();
      expect(eventsSpy).not.toHaveBeenCalled();

      act(() => {
        root.unmount();
      });
      const rootSafety = createRoot(container);
      store.me = { id: "staff:safety", roles: ["safety"], grants: [{ role: "safety", app: "ntwrk" }], via: "token", apps: ["ntwrk"] };
      act(() => {
        rootSafety.render(<CityOpsConsole />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(citiesSpy).not.toHaveBeenCalled();
      expect(venuesSpy).toHaveBeenCalledTimes(1);
      expect(eventsSpy).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Venues");
      expect(container.textContent).not.toContain("External events");

      act(() => {
        rootSafety.unmount();
      });
      venuesSpy.mockClear();
      const rootReviewer = createRoot(container);
      store.me = { id: "staff:reviewer", roles: ["reviewer"], grants: [{ role: "reviewer", app: "ntwrk" }], via: "token", apps: ["ntwrk"] };
      act(() => {
        rootReviewer.render(<CityOpsConsole />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(citiesSpy).not.toHaveBeenCalled();
      expect(venuesSpy).not.toHaveBeenCalled();
      expect(eventsSpy).toHaveBeenCalledTimes(1);

      act(() => {
        rootReviewer.unmount();
      });
      eventsSpy.mockClear();
      const rootAdmin = createRoot(container);
      store.me = { id: "staff:admin", roles: ["admin"], grants: [{ role: "admin", app: "ntwrk" }], via: "token", apps: ["ntwrk"] };
      act(() => {
        rootAdmin.render(<CityOpsConsole />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(citiesSpy).toHaveBeenCalledTimes(1);
      expect(venuesSpy).not.toHaveBeenCalled();
      expect(eventsSpy).not.toHaveBeenCalled();

      act(() => {
        rootAdmin.unmount();
      });
    } finally {
      restoreDom();
      void window.happyDOM.close();
    }
  });

  it("syncs TeenIntrosSwitch immediately on live WS store.teenIntrosStopped updates in real mode", async () => {
    const window = new Window({ url: "http://127.0.0.1/" });
    const restoreDom = installDom(window, {
      window,
      document: window.document,
      navigator: window.navigator,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.append(container as never);
    const root = createRoot(container);

    try {
      const { store } = await import("../web/store.ts");
      const { TeenIntrosSwitch } = await import("../web/admin.tsx");

      vi.spyOn(store, "config").mockResolvedValue({ status: 200, data: { teenIntrosStopped: false } as never });
      store.mode = "real";
      store.env = { capabilities: { staffActions: true, readOnly: false } } as never;
      store.teenIntrosStopped = false;
      store.me = { id: "staff:admin", roles: ["admin"], grants: [{ role: "admin", app: "ntwrk" }], via: "token", apps: ["ntwrk"] };

      act(() => {
        root.render(<TeenIntrosSwitch />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Active (friendship lanes)");

      await act(async () => {
        store.teenIntrosStopped = true;
        store.notify();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(container.textContent).toContain("Stopped (single-player only)");

      await act(async () => {
        store.teenIntrosStopped = false;
        store.notify();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(container.textContent).toContain("Active (friendship lanes)");

      act(() => {
        root.unmount();
      });
    } finally {
      restoreDom();
      void window.happyDOM.close();
    }
  });

  it("uses injected now clock in Lab for deterministic timestamps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obs-lab-clock-"));
    const fixedMs = Date.UTC(2026, 5, 15, 10, 30, 0);
    const lab = new Lab({ dir, concurrency: 0, clock: { now: () => fixedMs } });
    try {
      const run = await lab.start({ arms: ["consent"], seeds: [1], days: 1, app: "ntwrk" }, "staff:test");
      expect(run.createdAt).toBe(fixedMs);
      expect(run.id).toContain("lab-20260615T103000-");
      await lab.dispose();
      const after = await lab.get(run.id);
      expect(after?.finishedAt).toBe(fixedMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
