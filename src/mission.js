/**
 * Extract the YOUR MISSION section from AGENTS.md. Falls back to the full text
 * when no section heading exists.
 * @param {string} text
 * @returns {string}
 */
export function extractMission(text) {
  const lines = String(text ?? "").split(/\r?\n/u);
  const startIndex = lines.findIndex((line) => /^\s{0,3}#{0,6}\s*YOUR MISSION\b/iu.test(line));
  if (startIndex < 0) {
    return String(text ?? "").trim();
  }
