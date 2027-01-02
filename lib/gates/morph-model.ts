/**
 * How one copy of a page part becomes the next: which pieces are the same, what moved, what is new, what went, and
 * which part to look at. The drawing is in components/project/opx/morph-stage.ts; this only decides.
 *
 * Pure: no DOM. Checked in morph-model.assert.ts.
 */
import type { Copy, Look, Piece, Rect } from "./copy-model"

/** The words in a piece and everything inside it, as far as needed to tell two pieces apart. */
function words(p: Piece, max = 120): string {
  let out = (p.t ?? []).map((l) => l[4]).join(" ")
  for (const c of p.c ?? []) { if (out.length >= max) break; out += ` ${words(c, max - out.length)}` }
  return out.slice(0, max)
}
const ownWords = (p: Piece) => (p.t ?? []).map((l) => l[4]).join("\n")

/** Pairs two lists of pieces by a name for each, keeping both orders (the longest run they share). */
function common(a: Piece[], b: Piece[], name: (p: Piece) => string): [Piece, Piece][] {
  const n = a.length, m = b.length, A = a.map(name), B = b.map(name)
  if (!n || !m) return []
  const t = new Uint16Array((n + 1) * (m + 1)), at = (i: number, j: number) => i * (m + 1) + j
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[at(i, j)] = A[i] === B[j] ? t[at(i + 1, j + 1)] + 1 : Math.max(t[at(i + 1, j)], t[at(i, j + 1)])
  const out: [Piece, Piece][] = []
  for (let i = 0, j = 0; i < n && j < m;) { if (A[i] === B[j]) { out.push([a[i++], b[j++]]) } else if (t[at(i + 1, j)] >= t[at(i, j + 1)]) i++; else j++ }
  return out
}

/**
 * The pieces two copies share, old to new. Brothers are paired first by kind and words together, then by kind alone
 * (words that changed), then by words alone wherever they went (a row moved up or down the list).
 */
export function pairUp(a: Piece, b: Piece): Map<Piece, Piece> {
  const pairs = new Map<Piece, Piece>()
  const walk = (x: Piece, y: Piece) => {
    pairs.set(x, y)
    let left = x.c ?? [], right = y.c ?? []
    const take = (found: [Piece, Piece][]) => { const l = new Set(found.map((f) => f[0])), r = new Set(found.map((f) => f[1])); left = left.filter((p) => !l.has(p)); right = right.filter((p) => !r.has(p)); for (const [p, q] of found) walk(p, q) }
    take(common(left, right, (p) => `${p.k}|${words(p)}`))
    const moved: [Piece, Piece][] = [], used = new Set<Piece>()
    for (const p of left) { const w = words(p); const q = w ? right.find((r) => !used.has(r) && r.k === p.k && words(r) === w) : undefined; if (q) { used.add(q); moved.push([p, q]) } }
    take(moved)
    take(common(left, right, (p) => p.k))
  }
  walk(a, b)
  return pairs
}

export const lookOf = (c: Copy, p: Piece): Look => c.looks[p.s] ?? {}
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)
/** Does the piece itself look different, apart from where it is and how big it is? */
export function changedLooks(a: Copy, p: Piece, b: Copy, q: Piece): string[] {
  const x = lookOf(a, p), y = lookOf(b, q)
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k])
}
export const sameWords = (p: Piece, q: Piece) => ownWords(p) === ownWords(q)
export const sameDrawing = (a: Copy, p: Piece, b: Copy, q: Piece) => same(p.v, q.v) && (p.i === undefined ? undefined : a.images[p.i]) === (q.i === undefined ? undefined : b.images[q.i])

const visible = (r: Rect) => r[2] > 1 && r[3] > 1
/** Where a piece is really drawn, from its parent's corner: a row with no color of its own is only as wide as its words. */
function ink(c: Copy, p: Piece): Rect {
  const l = lookOf(c, p)
  if (p.v || p.i !== undefined || l.backgroundColor || l.backgroundImage || l.boxShadow || Object.keys(l).some((k) => /^border\w+Width$/.test(k))) return p.r
  const inside = [...(p.t ?? []).map(([x, y, w, h]): Rect => [x, y, w, h]), ...(p.c ?? []).map((k) => ink(c, k))].filter(visible)
  const r = inside.length ? around(inside)! : null
  return r ? [p.r[0] + r[0] - 4, p.r[1] + r[1] - 2, Math.min(r[2] + 8, p.r[2] + 8), r[3] + 4] : p.r
}
/**
 * The places where something really changed, in the copies' own pixels: new, gone, or different looks or words.
 * Pieces that only moved aside are not marked. A change inside a marked place is not marked again.
 */
export function changedPlaces(a: Copy, b: Copy, pairs = pairUp(a.root, b.root), max = 8): Rect[] {
  const out: Rect[] = [], matched = new Set(pairs.values())
  const add = (r: Rect, from: Copy) => { if (visible(r)) out.push([Math.max(0, r[0]), Math.max(0, r[1]), Math.min(from.w, r[2]), Math.min(from.h, r[3])]) }
  const gone = (p: Piece, ox: number, oy: number) => {
    const at = ink(a, p)
    if (!pairs.get(p)) return add([ox + at[0], oy + at[1], at[2], at[3]], a)
    for (const c of p.c ?? []) gone(c, ox + p.r[0], oy + p.r[1])
  }
  const now = (q: Piece, p: Piece | undefined, ox: number, oy: number) => {
    const at = ink(b, q)
    if (!p || !sameWords(p, q) || !sameDrawing(a, p, b, q) || changedLooks(a, p, b, q).length) return add([ox + at[0], oy + at[1], at[2], at[3]], b)
    for (const c of q.c ?? []) now(c, matched.has(c) ? back.get(c) : undefined, ox + q.r[0], oy + q.r[1])
  }
  const back = new Map([...pairs].map(([p, q]) => [q, p]))
  now(b.root, a.root, 0, 0)
  gone(a.root, 0, 0)
  return merge(out).sort((x, y) => y[2] * y[3] - x[2] * x[3]).slice(0, max)
}
/** Places that touch or nearly touch become one. */
export function merge(rects: Rect[], gap = 6): Rect[] {
  const list = rects.map((r) => [...r] as Rect)
  for (let again = true; again;) {
    again = false
    for (let i = 0; i < list.length && !again; i++) for (let j = i + 1; j < list.length; j++) {
      const [p, q] = [list[i], list[j]]
      if (p[0] > q[0] + q[2] + gap || q[0] > p[0] + p[2] + gap || p[1] > q[1] + q[3] + gap || q[1] > p[1] + p[3] + gap) continue
      list[i] = around([p, q])!; list.splice(j, 1); again = true; break
    }
  }
  return list
}
/** The one box around several. */
export function around(rects: Rect[]): Rect | null {
  if (!rects.length) return null
  const x = Math.min(...rects.map((r) => r[0])), y = Math.min(...rects.map((r) => r[1]))
  return [x, y, Math.max(...rects.map((r) => r[0] + r[2])) - x, Math.max(...rects.map((r) => r[1] + r[3])) - y]
}

export interface View { /** The part of the copy that is shown. */ x: number; y: number; w: number; h: number; scale: number; /** Is that less than all of it? */ close: boolean }
/**
 * Which part of a copy to show in a box, and how large. All of it when it can be read there. Otherwise close up on
 * what changed: on a phone a wide page part would be a speck. `whole` asks for all of it whatever its size.
 */
export function viewFor(size: { w: number; h: number }, changed: Rect | null, box: { w: number; h: number }, whole = false): View {
  const fit = Math.min(1, box.w / size.w, Math.max(box.h, 240) / size.h)
  const all: View = { x: 0, y: 0, w: size.w, h: size.h, scale: fit, close: false }
  const READ = 0.62
  if (whole || fit >= READ || !changed) return all
  const pad = 24
  // Never smaller than it can be read, never larger than it was, and the whole change in view when that is possible.
  const scale = Math.min(1, Math.max(READ, Math.min(box.w / (changed[2] + pad * 2), box.h / (changed[3] + pad * 2))))
  const w = Math.min(size.w, box.w / scale), h = Math.min(size.h, Math.max(Math.min(box.h / scale, changed[3] + pad * 2), Math.min(size.h, 220 / scale)))
  const place = (from: number, len: number, show: number, total: number) => Math.max(0, Math.min(total - show, len + pad * 2 > show ? from - pad : from + len / 2 - show / 2))
  return { x: place(changed[0], changed[2], w, size.w), y: place(changed[1], changed[3], h, size.h), w, h, scale, close: w < size.w - 1 || h < size.h - 1 }
}

/** Where on the whole way from first to last a time is: which step, and how far through it (0 to 1). */
export function stepAt(at: number, steps: number): { step: number; part: number } {
  const x = Math.min(Math.max(at, 0), 1) * steps, step = Math.min(steps - 1, Math.floor(x))
  return { step: Math.max(0, step), part: steps > 0 ? x - Math.max(0, step) : 0 }
}
