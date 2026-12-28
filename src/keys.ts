export const mac = /Mac/.test(globalThis.navigator?.platform ?? "");
/** A text that names keys the Mac's way (⇧⌘F, ⌘-click), as this computer's keyboard has them: Ctrl+Shift+F, Ctrl+click. */
export const keys = (text: string, onMac = mac) =>
  onMac ? text : text.replace(/([⌘⌥⇧]+)-?/g, (_, m: string) => (m.includes("⌘") ? "Ctrl+" : "") + (m.includes("⌥") ? "Alt+" : "") + (m.includes("⇧") ? "Shift+" : "")).replace(/↵/g, "Enter");
