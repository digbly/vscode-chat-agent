/**
 * Display formatters shared by the webview components. Locale-sensitive
 * formatting goes through Intl with a readable fallback.
 */

import type { UserInfo } from "../shared/types";

/** Compact token counts for the context meter: 842, 28.4k, 1.2M. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }
  if (value < 1000) {
    return String(Math.round(value));
  }
  if (value < 1_000_000) {
    const thousands = value / 1000;
    if (thousands >= 999.5) {
      // 999,500–999,999 rounds to 1000k; show 1.0M instead.
      const millions = value / 1_000_000;
      return `${(Math.round(millions * 10) / 10).toFixed(1)}M`;
    }
    const rounded = thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10;
    return `${rounded}k`;
  }
  const millions = value / 1_000_000;
  return `${(Math.round(millions * 10) / 10).toFixed(1)}M`;
}

/** Grouped exact number for tooltips and accessible labels. */
export function formatExactCount(value: number, locale: string): string {
  const rounded = Math.round(Number.isFinite(value) ? value : 0);
  try {
    return new Intl.NumberFormat(locale || "en").format(rounded);
  } catch {
    return String(rounded);
  }
}

/** Short localized date + time for conversation history rows. */
export function formatTimestamp(timestamp: number, locale: string): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return "";
  }
  const date = new Date(timestamp);
  try {
    return new Intl.DateTimeFormat(locale || "en", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function displayNameFor(user: UserInfo | undefined): string {
  if (!user) {
    return "";
  }
  return user.fullName?.trim() || user.email || "";
}

/** One or two initials for the account avatar. */
export function initialsFor(user: UserInfo | undefined): string {
  const name = displayNameFor(user);
  if (!name) {
    return "?";
  }
  const source = name.includes("@") ? name.split("@")[0] ?? name : name;
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return "?";
  }
  const letters = words
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? "")
    .join("");
  return letters.toUpperCase() || "?";
}

/** Split a workspace-relative path into directory prefix and file name. */
export function splitPath(path: string): { dir: string; base: string } {
  const index = path.lastIndexOf("/");
  if (index < 0) {
    return { dir: "", base: path };
  }
  return { dir: path.slice(0, index), base: path.slice(index + 1) };
}
