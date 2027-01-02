/**
 * A light copy of one part of a page, taken when a change is recorded, so the change can be watched moving from
 * before to after instead of comparing two pictures.
 *
 * Owner, 2027-01-02: "I wonder if it would be possible ... to just capture what's in the DOM and have a way to just
 * rebuild that. Quickly and easily." And after trying it: "It just consolidates it more. It's cleaner."
 *
 * A copy is not a web page. It is a list of boxes, lines of words, small pictures and icon shapes, each with its place
 * and its looks. It has no scripts, links, forms, addresses or hidden parts, and everything sent is read through
 * `parseFrames`, which keeps only what is named here. So an old copy can never act as the person who was signed in.
 * Email addresses, phone numbers and long codes in the words are dotted out here too, whoever sent them.
 *
 * Pure: no database, no DOM. Checked in copy-model.assert.ts.
 */

/** x, y, width, height. A piece's place is measured from its parent's corner; the root's from the copy's. */
export type Rect = [number, number, number, number]
/** One line of words as it was drawn: its place in its piece, and the words. */
export type Line = [number, number, number, number, string]
/** One shape of an icon: its tag, its attributes, the shapes inside it. */
export type Shape = [string, Record<string, string>, Shape[]?]
export interface Piece {
  /** What kind of piece it is, as a short code: the same piece in two copies has the same one. */
  k: string
  r: Rect
  /** Which of the copy's looks it has. */
  s: number
  /** Raised above the pieces after it. */
  z?: number
  t?: Line[]
  /** Which of the copy's pictures it shows. */
  i?: number
  /** An icon: its viewBox and shapes. */
  v?: { box: string; shapes: Shape[] }
  c?: Piece[]
}
export type Look = Record<string, string>
export interface Copy { w: number; h: number; looks: Look[]; images: string[]; root: Piece }
/** One moment of a change. `say` is what is happening, in the sender's words. */
export interface Frame { side: "before" | "after"; say: string; copy: Copy }

export const MAX_FRAMES = 8
/** The most a change's copies may be once unpacked. */
export const MAX_UNPACKED = 6 * 1024 * 1024
const MAX_PIECES = 6000, MAX_DEPTH = 80, MAX_LOOKS = 3000, MAX_IMAGES = 60, MAX_IMAGE = 400_000, MAX_IMAGES_TOTAL = 3_000_000, MAX_SIDE = 20_000

/** The looks a piece may have. Anything else that is sent is left out. */
export const LOOKS: ReadonlySet<string> = new Set([
  "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat",
  ...["Top", "Right", "Bottom", "Left"].flatMap((e) => [`border${e}Width`, `border${e}Style`, `border${e}Color`]),
  "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
  "boxShadow", "opacity", "color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariantNumeric", "letterSpacing",
  "textDecorationLine", "textShadow", "overflow", "objectFit", "objectPosition", "transform", "fill", "stroke",
])
const SHAPE_TAGS: ReadonlySet<string> = new Set(["g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"])
const SHAPE_ATTRS: ReadonlySet<string> = new Set(["d", "points", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height",
  "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "fill-rule", "clip-rule", "opacity", "fill-opacity", "stroke-opacity", "transform"])

/** A CSS value that can only draw: no addresses, no way out of the value it is in. */
export function safeLook(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 1500) return null
  if (!/^[\w\s#%.,()'"+\-/*]*$/.test(value)) return null
  return /url\s*\(|image-set|expression|element\s*\(|attr\s*\(|var\s*\(|env\s*\(|\/\*|\*\//i.test(value) ? null : value
}
const safeAttr = (v: unknown): string | null => (typeof v === "string" && v.length <= 20_000 && /^[\w\s#%.,()+\-]*$/.test(v) && !/url\s*\(/i.test(v) ? v : null)

const dots = (s: string) => s.replace(/\S/g, "•")
/** Words with the private parts dotted out: email addresses, phone and card numbers, sign-in codes and keys. */
export function hidePrivate(text: string): string {
  return text
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g, dots)
    .replace(/\beyJ[\w-]{8,}[\w.-]*/g, dots)
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/gi, dots)
    .replace(/(?<![\w.$])\+?\(?\d[\d\s().-]{8,}\d(?![\w%])/g, (m) => { const n = m.replace(/\D/g, "").length; return n >= 10 && n <= 19 && !/^\d{4}-\d\d-\d\d/.test(m) ? dots(m) : m })
}

const num = (v: unknown, lo = -MAX_SIDE, hi = MAX_SIDE): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v)) * 100) / 100 : null)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
function rect(v: unknown): Rect | null {
  if (!Array.isArray(v) || v.length < 4) return null
  const [x, y, w, h] = [num(v[0]), num(v[1]), num(v[2], 0), num(v[3], 0)]
  return x === null || y === null || w === null || h === null ? null : [x, y, w, h]
}
function shape(v: unknown, left: { n: number }, depth = 0): Shape | null {
  if (!Array.isArray(v) || typeof v[0] !== "string" || !SHAPE_TAGS.has(v[0]) || depth > 12 || left.n-- <= 0) return null
  const attrs: Record<string, string> = {}
  for (const [k, x] of Object.entries(obj(v[1]) ?? {})) { const a = SHAPE_ATTRS.has(k) ? safeAttr(x) : null; if (a !== null) attrs[k] = a }
  const inside = Array.isArray(v[2]) ? v[2].map((x) => shape(x, left, depth + 1)).filter((x): x is Shape => !!x) : []
  return inside.length ? [v[0], attrs, inside] : [v[0], attrs]
}

/** Reads one copy as it was sent, keeping only what a copy may hold. Null when there is nothing to draw. */
export function parseCopy(raw: unknown): Copy | null {
  const o = obj(raw)
  if (!o) return null
  const w = num(o.w, 1), h = num(o.h, 1)
  if (w === null || h === null) return null
  const looks = (Array.isArray(o.looks) ? o.looks : []).slice(0, MAX_LOOKS).map((l) => {
    const out: Look = {}
    for (const [k, v] of Object.entries(obj(l) ?? {})) { const s = LOOKS.has(k) ? safeLook(v) : null; if (s !== null) out[k] = s }
    return out
  })
  let total = 0
  const images = (Array.isArray(o.images) ? o.images : []).slice(0, MAX_IMAGES).map((v) => {
    if (typeof v !== "string" || v.length > MAX_IMAGE || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(v)) return ""
    total += v.length
    return total > MAX_IMAGES_TOTAL ? "" : v
  })
  const left = { n: MAX_PIECES }
  const piece = (v: unknown, depth: number): Piece | null => {
    const p = obj(v), r = rect(p?.r)
    if (!p || !r || depth > MAX_DEPTH || left.n-- <= 0) return null
    const out: Piece = { k: typeof p.k === "string" ? p.k.replace(/[^\w.]/g, "").slice(0, 40) : "", r, s: Number.isInteger(p.s) && (p.s as number) >= 0 && (p.s as number) < looks.length ? (p.s as number) : -1 }
    const z = num(p.z, 0, 9999); if (z) out.z = Math.round(z)
    if (Array.isArray(p.t)) {
      const t = p.t.slice(0, 400).flatMap((l): Line[] => { const b = rect(l), words = Array.isArray(l) ? l[4] : null; return b && typeof words === "string" && words.trim() ? [[...b, hidePrivate(words.slice(0, 400))]] : [] })
      if (t.length) out.t = t
    }
    if (Number.isInteger(p.i) && images[p.i as number]) out.i = p.i as number
    const icon = obj(p.v), box = icon ? safeAttr(icon.box) : null
    if (icon && box !== null && Array.isArray(icon.shapes)) { const n = { n: 200 }; const shapes = icon.shapes.map((x) => shape(x, n)).filter((x): x is Shape => !!x); if (shapes.length) out.v = { box, shapes } }
    if (Array.isArray(p.c)) { const c = p.c.map((x) => piece(x, depth + 1)).filter((x): x is Piece => !!x); if (c.length) out.c = c }
    return out
  }
  const root = piece(o.root, 0)
  return root && (root.c || root.t || root.i !== undefined || root.v) ? { w, h, looks, images, root } : null
}

/**
 * Reads the moments of a change as they were sent. They are kept in the order of the change: every before, then
 * every after. Returns none when there is not at least one of each, because there is nothing to move between.
 */
export function parseFrames(raw: unknown): { frames: Frame[]; error: string | null } {
  if (!Array.isArray(raw) || !raw.length) return { frames: [], error: "no copies were sent" }
  if (raw.length > MAX_FRAMES) return { frames: [], error: `at most ${MAX_FRAMES} moments can be kept` }
  const frames = raw.flatMap((v): Frame[] => {
    const o = obj(v), copy = parseCopy(o?.copy), side = o?.side === "before" || o?.side === "after" ? o.side : null
    return copy && side ? [{ side, say: typeof o?.say === "string" ? hidePrivate(o.say.replace(/\s+/g, " ").trim().slice(0, 160)) : "", copy }] : []
  })
  const before = frames.filter((f) => f.side === "before"), after = frames.filter((f) => f.side === "after")
  if (!before.length || !after.length) return { frames: [], error: "a before and an after copy are both needed" }
  return { frames: [...before, ...after], error: null }
}

/**
 * Where a change's copies are stored, worked out from where its before picture is. A change sent with copies keeps its
 * files together in a folder of its own (.../changes/<id>/before.webp); one sent without is .../changes/<id>-before.webp.
 * So whether a change can be watched is read from what is stored, and no column had to be added for it.
 */
export function copiesKey(beforeKey: string | null | undefined): string | null {
  const m = /^(gates\/[\w-]+\/changes\/[\w-]+)\/before\.(?:jpg|png|webp)$/.exec(beforeKey ?? "")
  return m ? `${m[1]}/copies.json.gz` : null
}
