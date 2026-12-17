import type { KeyboardEvent } from "react";

type RowKey = Pick<KeyboardEvent<HTMLDivElement>, "key" | "type" | "target" | "currentTarget" | "repeat" | "preventDefault" | "stopPropagation">;

export function handleFeedRowKey(event: RowKey, onOpen: () => void): void {
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  // Both halves of the Space press belong to the row: keyup opens it, so
  // it must not bubble to window handlers any more than keydown does.
  if (event.key === " ") event.stopPropagation();
  if (!event.repeat && (event.key === "Enter" ? event.type === "keydown" : event.type === "keyup")) onOpen();
}
