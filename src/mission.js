/**
 * @param {number} timestampMs
 * @returns {string}
 */
export function localDayKey(timestampMs) {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * @param {number} timestampMs
 * @returns {number}
 */
export function nextLocalMidnight(timestampMs) {
  const date = new Date(timestampMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
}

/**
 * @param {string} text
 * @returns {"QUOTA DONE" | "DAY DONE" | "TASK COMPLETE" | null}
 */
export function detectStopMarker(text) {
  const upper = String(text ?? "").toUpperCase();
  /** @type {{ marker: "QUOTA DONE" | "DAY DONE" | "TASK COMPLETE", index: number } | null} */
  let best = null;
  for (const marker of STOP_MARKERS) {
    const index = upper.lastIndexOf(marker);
    if (index < 0) {
      continue;
    }
    if (!best || index > best.index) {
      best = { marker: /** @type {"QUOTA DONE" | "DAY DONE" | "TASK COMPLETE"} */ (marker), index };
    }
  }
  return best?.marker ?? null;
}
