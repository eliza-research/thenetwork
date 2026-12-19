import type { KeyboardEvent } from "react";

type RowKey = Pick<KeyboardEvent<HTMLDivElement>, "key" | "type" | "target" | "currentTarget" | "repeat" | "altKey" | "ctrlKey" | "metaKey" | "preventDefault" | "stopPropagation">;

export function handleFeedRowKey(event: RowKey, onOpen: () => void): void {
  // A modified press is a shortcut (Ctrl+Enter, Alt+Space, Cmd+Enter), not row activation:
  // leave it to the browser instead of opening the row and swallowing the key.
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  if (event.key === " " && event.type === "keydown") event.stopPropagation();
  if (!event.repeat && (event.key === "Enter" ? event.type === "keydown" : event.type === "keyup")) onOpen();
}
