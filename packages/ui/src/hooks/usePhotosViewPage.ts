// spec/photosViewPage.md, "Photo view page"
import { useEffect, useRef, useState } from "react";
import {
  canAnswerViewImage,
  canAnswerViewOpen,
  canAnswerReport,
  enabled,
  type Event,
  initial,
  type PhotosViewPage,
  step,
  viewPhotosHeld,
} from "@thenetwork/core/rules/photosViewPage";
import { loadPhotoView, openPhotoView, photoViewTokenWellFormed, reportPhotoView } from "../api/photosView.ts";
import { takeLinkFragment } from "../lib/stepLink.ts";

/** One photo that the page shows: its place in the offer and the object URL of its bytes in memory. */
export interface ViewedPhoto {
  n: number;
  url: string;
}

/** The photo view page state and the actions that change it. The names match the `PhotosViewPageView` props. */
export interface PhotosViewController {
  page: PhotosViewPage;
  /** The photos that loaded, in offer order. Empty unless the machine holds photos. */
  photos: ViewedPhoto[];
  /** The sender's first name from the open answer; "" before the tap. */
  fromFirstName: string;
  onTap: () => void;
  onAskReport: () => void;
  onKeepViewing: () => void;
  onReport: () => void;
}

type PhotosViewData = Omit<PhotosViewController, `on${string}`>;

const start: PhotosViewData = { page: initial, photos: [], fromFirstName: "" };

/**
 * Runs the photo view page: each server answer becomes one event of the generated machine, and nothing here decides what
 * the machine decides. No timer closes the photos: the link stays valid until the sender takes them back. The token and the object URLs stay in the memory of this hook only.
 * @model spec/photosViewPage.md
 */
export function usePhotosViewPage(): PhotosViewController {
  const [data, setData] = useState(start);
  const current = useRef(start);
  const token = useRef("");
  const mounted = useRef(true);
  const generation = useRef(0);

  const [actions] = useState(() => {
    const release = (photos: readonly ViewedPhoto[]) => {
      for (const photo of photos) URL.revokeObjectURL(photo.url);
    };
    const commit = (next: PhotosViewData) => {
      if (!mounted.current) return;
      const held = viewPhotosHeld(next.page);
      if (!held) release(next.photos);
      const settled = held ? next : { ...next, photos: [] };
      if (!settled.page.linkHeld) token.current = "";
      current.current = settled;
      setData(settled);
    };
    const send = (event: Event, fields: Partial<PhotosViewData> = {}): PhotosViewPage | undefined => {
      if (!mounted.current) return undefined;
      const before = current.current;
      if (!enabled(before.page, event)) return undefined;
      const page = step(before.page, event);
      commit({ ...before, ...fields, page });
      return current.current.page;
    };
    const loadPhotos = async (count: number, gen: number, link: string) => {
      for (let n = 1; n <= count; n++) {
        if (!mounted.current || generation.current !== gen || token.current !== link || !canAnswerViewImage(current.current.page)) return;
        const image = await loadPhotoView(link, n);
        if (!mounted.current || generation.current !== gen || token.current !== link) {
          if (image.url !== undefined) URL.revokeObjectURL(image.url);
          return;
        }
        const photos = image.url === undefined ? current.current.photos : [...current.current.photos, { n, url: image.url }];
        const after = send({ type: "answerViewImage", image: image.answer }, { photos });
        if (!after && image.url !== undefined) URL.revokeObjectURL(image.url);
        if (!after) return;
      }
    };
    const open = () => {
      const fragment = takeLinkFragment().replace(/^#/, "");
      const opened = send({ type: "openViewPage", tokenWellFormed: photoViewTokenWellFormed(fragment) });
      if (opened?.linkHeld) token.current = fragment;
    };
    const reloadOnHashChange = () => {
      if (!mounted.current || window.location.hash === "") return;
      generation.current += 1;
      release(current.current.photos);
      token.current = "";
      commit(start);
      open();
    };
    return {
      open,
      reloadOnHashChange,
      close: () => {
        mounted.current = false;
        generation.current += 1;
        release(current.current.photos);
        token.current = "";
        current.current = start;
      },
      onTap: async () => {
        const link = token.current;
        if (link === "") return;
        const gen = generation.current;
        const next = send({ type: "tapToView" });
        if (!next || !canAnswerViewOpen(next)) return;
        const result = await openPhotoView(link);
        if (!mounted.current || generation.current !== gen || token.current !== link) return;
        const after = send({ type: "answerViewOpen", openAnswer: result.answer }, result.answer.kind === "OpenShown" ? { fromFirstName: result.fromFirstName } : {});
        if (!after || after.screen !== "ViewShowing") return;
        await loadPhotos(after.count, gen, link);
      },
      onAskReport: () => {
        send({ type: "askToReport" });
      },
      onKeepViewing: () => {
        send({ type: "keepViewing" });
      },
      onReport: async () => {
        const link = token.current;
        if (link === "") return;
        const gen = generation.current;
        const next = send({ type: "sendReport" });
        if (!next || !canAnswerReport(next)) return;
        const report = await reportPhotoView(link);
        if (!mounted.current || generation.current !== gen || token.current !== link) return;
        send({ type: "answerReport", report });
      },
    };
  });

  useEffect(() => {
    mounted.current = true;
    let active = true;
    queueMicrotask(() => {
      if (!active || !mounted.current) return;
      actions.open();
    });
    window.addEventListener("hashchange", actions.reloadOnHashChange);
    return () => {
      active = false;
      window.removeEventListener("hashchange", actions.reloadOnHashChange);
      actions.close();
    };
  }, [actions]);

  return {
    ...data,
    onTap: () => void actions.onTap(),
    onAskReport: actions.onAskReport,
    onKeepViewing: actions.onKeepViewing,
    onReport: () => void actions.onReport(),
  };
}
