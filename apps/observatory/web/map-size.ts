export function observeMapSize(container: HTMLElement, invalidate: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  let observing = true;
  let lastWidth = container.clientWidth;
  let lastHeight = container.clientHeight;
  const observer = new ResizeObserver(() => {
    if (!observing || container.clientWidth <= 0 || container.clientHeight <= 0) return;
    if (container.clientWidth === lastWidth && container.clientHeight === lastHeight) return;
    lastWidth = container.clientWidth;
    lastHeight = container.clientHeight;
    invalidate();
  });
  observer.observe(container);
  return () => {
    observing = false;
    observer.disconnect();
  };
}
