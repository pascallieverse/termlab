// The picture behind the terminals (Settings → Terminal). The app keeps a copy of the chosen
// file (src-tauri/src/background_image.rs); here it's a blob URL that styles.css draws under
// each terminal, over the theme's own background. The terminals only become see-through while
// there is one (see terminalTheme).

import { useSyncExternalStore } from "react";
import { api } from "./api";
import { PREFS_EVENT, getPrefs } from "./prefs";

export const BACKGROUND_IMAGE_EVENT = "termlab-background-image";
export const BACKGROUND_IMAGE_TYPES = ["png", "jpg", "jpeg", "webp", "gif"];

let url: string | null = null;

export function hasBackgroundImage(): boolean {
  return url !== null;
}

/** Shows `bytes` as the picture (none when empty). Rejects when the web view can't draw them. */
async function show(bytes: ArrayBuffer) {
  let next: string | null = null;
  if (bytes.byteLength > 0) {
    next = URL.createObjectURL(new Blob([bytes]));
    const img = new Image();
    img.src = next;
    try {
      await img.decode();
    } catch {
      URL.revokeObjectURL(next);
      throw new Error("That image is damaged and can't be shown.");
    }
  }
  const previous = url;
  url = next;
  const root = document.documentElement;
  if (next) root.style.setProperty("--terminal-image", `url("${next}")`);
  else root.style.removeProperty("--terminal-image");
  root.toggleAttribute("data-terminal-image", next !== null);
  if (previous) URL.revokeObjectURL(previous);
  window.dispatchEvent(new Event(BACKGROUND_IMAGE_EVENT));
}

function applyPrefs() {
  const { terminalImageVisibility, terminalImageFit } = getPrefs();
  const root = document.documentElement;
  root.style.setProperty("--terminal-image-opacity", String(terminalImageVisibility / 100));
  root.dataset.terminalImageFit = terminalImageFit;
}

/** Shows the saved picture, and follows its settings from then on. */
export function loadBackgroundImage() {
  applyPrefs();
  window.addEventListener(PREFS_EVENT, applyPrefs);
  // Without its picture the terminal is still complete; Settings then offers to choose one.
  api.backgroundImage().then(show).catch((e: unknown) => console.warn("background image:", e));
}

export async function setBackgroundImage(path: string) {
  const bytes = await api.setBackgroundImage(path);
  try {
    await show(bytes);
  } catch (e) {
    await removeBackgroundImage();
    throw e;
  }
}

export async function removeBackgroundImage() {
  await api.removeBackgroundImage();
  await show(new ArrayBuffer(0));
}

function subscribe(listener: () => void) {
  window.addEventListener(BACKGROUND_IMAGE_EVENT, listener);
  return () => window.removeEventListener(BACKGROUND_IMAGE_EVENT, listener);
}

export function useHasBackgroundImage(): boolean {
  return useSyncExternalStore(subscribe, hasBackgroundImage);
}
