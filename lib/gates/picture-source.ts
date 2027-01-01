/**
 * Pictures handed to a Claude page: which one is meant, and how large it is sent.
 *
 * A Claude page cannot load a picture from another address, so the picture travels inside the answer. It is made
 * smaller first: a phone needs about 900 pixels across, and a small answer arrives fast.
 *
 * Pure. Checked in picture-source.assert.ts.
 */
import { isUuid } from "@/lib/api/ids"

/** scan: a picture from Checks. frame: a flow's frame. before / after: the two pictures of a change. */
export const PICTURE_SOURCES = ["scan", "frame", "before", "after"] as const
export type PictureSource = (typeof PICTURE_SOURCES)[number]

export const DEFAULT_WIDTH = 900
const MIN_WIDTH = 120
const MAX_WIDTH = 1600
/** WebP cannot be taller than 16,383; a page screenshot this long is shrunk to fit. */
export const MAX_HEIGHT = 8000

/** The width to send: what was asked, kept within what is useful; 900 when nothing sensible was asked. */
export function pictureWidth(asked?: number): number {
  if (typeof asked !== "number" || !Number.isFinite(asked)) return DEFAULT_WIDTH
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, asked)))
}

/** How many entries a list returns: 1 to 100, 30 when not said. */
export function listLimit(asked?: number): number {
  if (typeof asked !== "number" || !Number.isFinite(asked)) return 30
  return Math.round(Math.min(100, Math.max(1, asked)))
}

/** What is wrong with a request for a picture, or null. */
export function pictureProblem(source: string, id: string): string | null {
  if (!(PICTURE_SOURCES as readonly string[]).includes(source)) return `source is one of: ${PICTURE_SOURCES.join(", ")}`
  return isUuid(id) ? null : "Picture not found or access denied"
}
