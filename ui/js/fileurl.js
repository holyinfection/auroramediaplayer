// Resolved URLs for covers and other media that may need the service's help.

import { settings } from './state.js';

// Exported so settings-view.js can keep re-exporting it for older callers.
export let wallpaperUrl = '';       // resolved http URL for the current wallpaper

/** Record the URL the current wallpaper was loaded from ('' when cleared). */
export function setWallpaperUrl(url) {
  wallpaperUrl = url || '';
}

/** Covers come from the platforms as https URLs; local paths are not used. */
export function toFileUrl(path) {
  if (!path) return '';
  if (/^(https?|data|blob):/i.test(path)) return path;
  if (path === settings?.wallpaper && wallpaperUrl) return wallpaperUrl;
  return '';
}
