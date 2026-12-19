export function observeMapSize(container: HTMLElement, invalidate: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  let observing = true;
  let lastWidth = container.clientWidth, lastHeight = container.clientHeight;
  const observer = new ResizeObserver(() => {
    const width = container.clientWidth, height = container.clientHeight;
    if (!observing || (width === lastWidth && height === lastHeight)) return;
    lastWidth = width; lastHeight = height;
    if (width > 0 && height > 0) invalidate();
  });
  observer.observe(container);
  return () => {
    observing = false;
    observer.disconnect();
  };
}
