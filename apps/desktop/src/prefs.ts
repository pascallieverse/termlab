// Per-viewer preferences chosen in Settings (notifications, header, terminal), kept in localStorage.
// Changes apply at once: components read them through `usePrefs()` or listen for PREFS_EVENT.

import { useSyncExternalStore } from "react";

export type CursorStyle = "bar" | "block" | "underline";
export type ImageFit = "fill" | "fit" | "tile";

export interface Prefs {
  /** A native notification when a session asks for you. */
  notifyNeedsYou: boolean;
  /** A native notification when a session finishes while Termlab is in the background. */
  notifyFinished: boolean;
  /** Coming back to Termlab after a notification shows the session it was about. */
  openNotifiedSession: boolean;
  /** The dock / taskbar badge counting sessions that need you. */
  dockBadge: boolean;
  /** CPU, memory and GPU use in the header; off, nothing is measured either. */
  systemMonitor: boolean;
  terminalFontSize: number;
  terminalLineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** Lines per mouse-wheel / trackpad step, as a multiplier of xterm's default. */
  terminalScrollSpeed: number;
  /** How strongly the picture behind the terminals shows, in percent. */
  terminalImageVisibility: number;
  terminalImageFit: ImageFit;
}

export const DEFAULT_PREFS: Prefs = {
  notifyNeedsYou: true,
  notifyFinished: true,
  openNotifiedSession: true,
  dockBadge: true,
  systemMonitor: true,
  terminalFontSize: 13,
  terminalLineHeight: 1.15,
  cursorStyle: "block",
  cursorBlink: true,
  terminalScrollSpeed: 1,
  terminalImageVisibility: 25,
  terminalImageFit: "fill",
};

export const FONT_SIZE_RANGE = { min: 10, max: 20 } as const;
export const IMAGE_VISIBILITY_RANGE = { min: 5, max: 100, step: 5 } as const;
export const LINE_HEIGHTS = [
  { value: 1, label: "Compact" },
  { value: 1.15, label: "Normal" },
  { value: 1.3, label: "Roomy" },
] as const;

export const SCROLL_SPEEDS = [
  { value: 1, label: "Normal" },
  { value: 3, label: "Fast" },
  { value: 6, label: "Faster" },
] as const;

const KEY = "termlab.prefs";
export const PREFS_EVENT = "termlab-prefs";

function load(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs>;
    return sanitize({ ...DEFAULT_PREFS, ...(raw && typeof raw === "object" ? raw : {}) });
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function sanitize(p: Prefs): Prefs {
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const size = Number(p.terminalFontSize);
  const lineHeight = Number(p.terminalLineHeight);
  const scrollSpeed = Number(p.terminalScrollSpeed);
  const visibility = Number(p.terminalImageVisibility);
  return {
    notifyNeedsYou: bool(p.notifyNeedsYou, DEFAULT_PREFS.notifyNeedsYou),
    notifyFinished: bool(p.notifyFinished, DEFAULT_PREFS.notifyFinished),
    openNotifiedSession: bool(p.openNotifiedSession, DEFAULT_PREFS.openNotifiedSession),
    dockBadge: bool(p.dockBadge, DEFAULT_PREFS.dockBadge),
    systemMonitor: bool(p.systemMonitor, DEFAULT_PREFS.systemMonitor),
    terminalFontSize: Number.isFinite(size)
      ? Math.min(FONT_SIZE_RANGE.max, Math.max(FONT_SIZE_RANGE.min, Math.round(size)))
      : DEFAULT_PREFS.terminalFontSize,
    terminalLineHeight: LINE_HEIGHTS.some((l) => l.value === lineHeight) ? lineHeight : DEFAULT_PREFS.terminalLineHeight,
    cursorStyle: (["bar", "block", "underline"] as const).includes(p.cursorStyle) ? p.cursorStyle : DEFAULT_PREFS.cursorStyle,
    cursorBlink: bool(p.cursorBlink, DEFAULT_PREFS.cursorBlink),
    terminalScrollSpeed: SCROLL_SPEEDS.some((s) => s.value === scrollSpeed) ? scrollSpeed : DEFAULT_PREFS.terminalScrollSpeed,
    terminalImageVisibility: Number.isFinite(visibility)
      ? Math.min(IMAGE_VISIBILITY_RANGE.max, Math.max(IMAGE_VISIBILITY_RANGE.min, Math.round(visibility)))
      : DEFAULT_PREFS.terminalImageVisibility,
    terminalImageFit: (["fill", "fit", "tile"] as const).includes(p.terminalImageFit) ? p.terminalImageFit : DEFAULT_PREFS.terminalImageFit,
  };
}

let prefs: Prefs = load();

export function getPrefs(): Prefs {
  return prefs;
}

export function setPrefs(patch: Partial<Prefs>) {
  prefs = sanitize({ ...prefs, ...patch });
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable: the choice lasts for this window only.
  }
  window.dispatchEvent(new Event(PREFS_EVENT));
}

function subscribe(listener: () => void) {
  window.addEventListener(PREFS_EVENT, listener);
  return () => window.removeEventListener(PREFS_EVENT, listener);
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs);
}
