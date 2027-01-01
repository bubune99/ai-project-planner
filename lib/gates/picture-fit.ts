/**
 * How wide to draw a picture that is much wider than the box it sits in.
 *
 * Shrinking a 3,440-pixel screenshot into a 400-pixel box makes it about a ninth of its size: nothing in it can be
 * read. Such a picture is drawn wider than its box, and the box scrolls sideways. A picture that fits, or nearly
 * fits, is left alone.
 *
 * Pure. Checked in picture-fit.assert.ts.
 */
export function readableWidth(natural: number, box: number): number | null {
  if (!(natural > 0) || !(box > 0)) return null
  // Left alone while shrinking keeps it at 55% of its size or more.
  if (box / natural >= 0.55) return null
  // Otherwise drawn at 55% of its size, never narrower than the box and never wider than 1,400.
  return Math.round(Math.max(box, Math.min(1400, natural * 0.55)))
}

/**
 * How wide to draw a picture that fits its box: never larger than it is, and short enough to be seen whole.
 *
 * Owner's screen, 2027-01-01, 3,440 wide: a phone-sized picture was stretched to half the window and only a corner of
 * it could be seen at once. A very tall picture stays at least 320 wide (or its own width), so it can still be read.
 */
export function fittedWidth(natural: { w: number; h: number }, box: number, viewHeight: number): number | null {
  if (!(natural.w > 0) || !(natural.h > 0) || !(box > 0) || !(viewHeight > 0)) return null
  const whole = (viewHeight * 0.7 * natural.w) / natural.h
  return Math.round(Math.min(box, natural.w, Math.max(whole, 320)))
}
