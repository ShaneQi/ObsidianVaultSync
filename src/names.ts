// File names every device can create. Obsidian refuses \ / : in a file name on
// every platform, Windows also refuses * ? " < > |, and a name ending in a dot
// or a space. macOS and iOS do allow these on disk (a Finder "/" is a ":" on
// disk), so such a file can sync up from one device and then fail on all others.

const BAD_CHAR = /[\\:*?"<>|\u0000-\u001f]/;
const BAD_CHARS = new RegExp(BAD_CHAR.source, "g");

/** True if some device could not create a file at this path. */
export function isUnsafePath(path: string): boolean {
  return path.split("/").some((part) => BAD_CHAR.test(part) || /[. ]$/.test(part));
}

/** The same path with each unsafe character replaced by "-", and trailing dots and spaces trimmed. */
export function safePath(path: string): string {
  return path
    .split("/")
    .map((part) => part.replace(BAD_CHARS, "-").replace(/[. ]+$/, "") || "-")
    .join("/");
}
