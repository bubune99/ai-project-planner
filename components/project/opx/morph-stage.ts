/**
 * Draws the copies of a change and moves one into the next. What is the same, new, gone or changed is decided in
 * lib/gates/morph-model.ts; this only draws it.
 *
 * It draws inside a sandboxed frame that runs no scripts, with plain boxes, words and pictures made one by one from
 * the copy, never from HTML. So a copy cannot run anything, follow a link or act as the person who was signed in.
 * Every movement is a paused animation that is set to a time, so the slider and the Play button use the same thing.
 */
import type { Copy, Look, Piece, Rect, Shape } from "@/lib/gates/copy-model"
import { changedLooks, changedPlaces, lookOf, pairUp, sameDrawing, sameWords, type View } from "@/lib/gates/morph-model"

/** What the frame starts as: an empty page that lets nothing in. */
export const STAGE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:#fff}
#at{position:absolute;left:0;top:0;transform-origin:0 0}
.scene{position:absolute;inset:0}.scene[hidden]{display:none}
.p,.w,.a,.s{position:absolute;box-sizing:border-box;margin:0;padding:0}.w,.a,.s{left:0;top:0;width:100%;height:100%}
.w>span{position:absolute;white-space:pre;transform-origin:0 50%}
.a{display:block;max-width:none}
.m{position:absolute;border-radius:6px;z-index:100000}
</style></head><body><div id="at"></div></body></html>`

const MS = 1000, MOVE = "cubic-bezier(.3,0,.15,1)", SVG = "http://www.w3.org/2000/svg"
const SIDES = ["Top", "Right", "Bottom", "Left"], RADII = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"]
/** Each part of a piece has its own looks, so a border that grows never pushes the words, and words can fade alone. */
const PIECE = [...RADII, "overflow", "boxShadow", "opacity", "transform"]
const SKIN = [...RADII, "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", ...SIDES.flatMap((s) => [`border${s}Width`, `border${s}Style`, `border${s}Color`])]
const WORDS = ["color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariantNumeric", "letterSpacing", "textDecorationLine", "textShadow"]
const ART = [...RADII, "color", "fill", "stroke", "objectFit", "objectPosition"]
/** What a look is when a copy leaves it out. Only these are moved; the rest (a typeface, a picture's fit) just change. */
const PLAIN: Look = {
  ...Object.fromEntries(RADII.map((r) => [r, "0px"])), ...Object.fromEntries(SIDES.flatMap((s) => [[`border${s}Width`, "0px"], [`border${s}Color`, "rgba(0, 0, 0, 0)"]])),
  backgroundColor: "rgba(0, 0, 0, 0)", boxShadow: "none", opacity: "1", transform: "none", color: "rgb(0, 0, 0)", fill: "rgb(0, 0, 0)", stroke: "none", fontSize: "16px", letterSpacing: "0px", textShadow: "none",
}
const css = (el: Element) => (el as HTMLElement).style as unknown as Record<string, string>
const dress = (el: Element, look: Look, keys: string[]) => { const s = css(el); for (const k of keys) if (look[k] !== undefined) s[k] = look[k] }
const px = (n: number) => `${n}px`
const hasSkin = (l: Look) => !!(l.backgroundColor || l.backgroundImage || SIDES.some((s) => l[`border${s}Width`]))

interface Drawn { el: HTMLElement; skin: HTMLElement | null; words: HTMLElement | null; art: Element | null }
type Fit = [HTMLElement, number]

function shapes(doc: Document, list: Shape[], into: Element) {
  for (const [tag, attrs, inside] of list) { const el = doc.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); if (inside) shapes(doc, inside, el); into.append(el) }
}
function drawWords(doc: Document, p: Piece, look: Look, fits: Fit[]): HTMLElement | null {
  if (!p.t) return null
  const box = doc.createElement("div"); box.className = "w"; dress(box, look, WORDS)
  for (const [x, y, w, h, words] of p.t) {
    const s = doc.createElement("span"); s.textContent = words
    Object.assign(s.style, { left: px(x), top: px(y), height: px(h), lineHeight: px(h) }); box.append(s); fits.push([s, w])
  }
  return box
}
function drawArt(doc: Document, c: Copy, p: Piece, look: Look): Element | null {
  let el: Element | null = null
  if (p.v) { el = doc.createElementNS(SVG, "svg"); el.setAttribute("viewBox", p.v.box); shapes(doc, p.v.shapes, el) }
  else if (p.i !== undefined && c.images[p.i]) { const img = doc.createElement("img"); img.alt = ""; img.src = c.images[p.i]; el = img }
  if (el) { el.setAttribute("class", "a"); dress(el, look, ART) }
  return el
}
function drawSkin(doc: Document, look: Look) { const s = doc.createElement("div"); s.className = "s"; dress(s, look, SKIN); return s }
function draw(doc: Document, c: Copy, p: Piece, fits: Fit[], kept?: Map<Piece, Drawn>): Drawn {
  const el = doc.createElement("div"), look = lookOf(c, p); el.className = "p"; dress(el, look, PIECE)
  Object.assign(el.style, { left: px(p.r[0]), top: px(p.r[1]), width: px(p.r[2]), height: px(p.r[3]), ...(p.z ? { zIndex: String(p.z) } : {}) })
  const d: Drawn = { el, skin: hasSkin(look) ? drawSkin(doc, look) : null, words: drawWords(doc, p, look, fits), art: drawArt(doc, c, p, look) }
  for (const part of [d.skin, d.art, d.words]) if (part) el.append(part)
  for (const k of p.c ?? []) el.append(draw(doc, c, k, fits, kept).el)
  kept?.set(p, d)
  return d
}
/** Words drawn in another typeface than the page's own are squeezed or stretched to the width they had. */
function fit(fits: Fit[]) {
  const natural = fits.map(([s]) => s.offsetWidth)
  fits.forEach(([s, w], i) => { const k = natural[i] ? w / natural[i] : 1; if (Math.abs(k - 1) > 0.01) s.style.transform = `scaleX(${Math.min(1.6, Math.max(0.4, k)).toFixed(4)})` })
}

interface Scene { el: HTMLElement; marks: HTMLElement; moves: Animation[] }

/** One step: the newer copy drawn as it ends up, with every difference from the older one as a movement into it. */
function scene(doc: Document, A: Copy, B: Copy, marked: Rect[], into: HTMLElement): Scene {
  const el = doc.createElement("div"); el.className = "scene"
  const fits: Fit[] = [], now = new Map<Piece, Drawn>(), moves: Animation[] = [], pairs = pairUp(A.root, B.root)
  el.append(draw(doc, B, B.root, fits, now).el)
  into.append(el)
  const go = (x: Element | null, frames: Keyframe[], easing = "linear") => { if (!x) return; const a = x.animate(frames, { duration: MS, easing, fill: "both" }); a.pause(); moves.push(a) }
  const leave = (x: Element | null, by = 0.4) => go(x, [{ opacity: 1, offset: 0 }, { opacity: 0, offset: by }, { opacity: 0, offset: 1 }])
  const arrive = (x: Element | null, from = 0.3, to = 1) => go(x, [{ opacity: 0, offset: 0 }, { opacity: 0, offset: from }, { opacity: 1, offset: to }, ...(to < 1 ? [{ opacity: 1, offset: 1 }] : [])])
  const looks = (x: Element | null, p: Look, q: Look, keys: string[]) => {
    const from: Look = {}, to: Look = {}
    for (const k of keys) if (k in PLAIN && p[k] !== q[k]) { from[k] = p[k] ?? PLAIN[k]; to[k] = q[k] ?? PLAIN[k] }
    if (Object.keys(from).length) go(x, [from, to], MOVE)
  }
  for (const [p, q] of pairs) {
    const d = now.get(q)!, x = lookOf(A, p), y = lookOf(B, q)
    const dx = p.r[0] - q.r[0], dy = p.r[1] - q.r[1]
    if (Math.abs(dx) > 0.3 || Math.abs(dy) > 0.3) go(d.el, [{ translate: `${dx}px ${dy}px` }, { translate: "0px 0px" }], MOVE)
    if (Math.abs(p.r[2] - q.r[2]) > 0.3 || Math.abs(p.r[3] - q.r[3]) > 0.3) go(d.el, [{ width: px(p.r[2]), height: px(p.r[3]) }, { width: px(q.r[2]), height: px(q.r[3]) }], MOVE)
    if (changedLooks(A, p, B, q).length) {
      looks(d.el, x, y, PIECE)
      if (!d.skin && hasSkin(x)) { d.skin = drawSkin(doc, {}); d.el.prepend(d.skin) }
      // A border that appears or goes has its line style all the way, and grows from nothing.
      if (d.skin) { const s = css(d.skin); for (const side of SIDES) if (!y[`border${side}Width`] && x[`border${side}Style`]) s[`border${side}Style`] = x[`border${side}Style`]; looks(d.skin, x, y, SKIN) }
    }
    if (sameWords(p, q)) {
      if (d.words) looks(d.words, x, y, WORDS)
      p.t?.forEach((l, i) => { const m = q.t![i], ax = l[0] - m[0], ay = l[1] - m[1]; if (Math.abs(ax) > 0.3 || Math.abs(ay) > 0.3) go(d.words!.children[i], [{ translate: `${ax}px ${ay}px` }, { translate: "0px 0px" }], MOVE) })
    } else {
      const old = drawWords(doc, p, x, fits)
      if (old) { d.words ? d.words.before(old) : d.el.append(old); leave(old) }
      arrive(d.words)
    }
    if (sameDrawing(A, p, B, q)) { if (d.art) looks(d.art, x, y, ART) }
    else {
      const old = drawArt(doc, A, p, x), picture = p.i !== undefined && q.i !== undefined
      if (old) {
        d.art ? d.art.before(old) : d.el.append(old)
        // One picture over another: the old one stays until the new one covers it, so the page never shows through.
        if (picture) { Object.assign((old as HTMLElement).style, { width: px(p.r[2]), height: px(p.r[3]) }); go(old, [{ opacity: 1, offset: 0 }, { opacity: 1, offset: 0.7 }, { opacity: 0, offset: 1 }]) } else leave(old)
      }
      if (picture) arrive(d.art, 0.1, 0.7); else arrive(d.art)
    }
    // What went is drawn where it stood, between the same brothers, and fades.
    const was = p.c ?? []
    was.forEach((c, i) => {
      if (pairs.has(c)) return
      const g = draw(doc, A, c, fits).el, next = was.slice(i + 1).map((n) => pairs.get(n)).find((n) => n && (q.c ?? []).includes(n))
      if (next) now.get(next)!.el.before(g); else d.el.append(g)
      go(g, [{ opacity: lookOf(A, c).opacity ?? 1, offset: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 0, offset: 1 }])
    })
  }
  // What is new comes in once, with everything in it.
  const back = new Set(pairs.values())
  for (const q of back) for (const c of q.c ?? []) if (!back.has(c)) {
    const o = lookOf(B, c).opacity ?? 1
    go(now.get(c)!.el, [{ opacity: 0, translate: "0px 12px", offset: 0 }, { opacity: 0, translate: "0px 12px", offset: 0.3 }, { opacity: o, translate: "0px 0px", offset: 1 }])
  }
  fit(fits)
  const marks = doc.createElement("div"); marks.className = "scene"; marks.style.zIndex = "100000"
  for (const r of marked) { const m = doc.createElement("div"); m.className = "m"; Object.assign(m.style, { left: px(r[0]), top: px(r[1]), width: px(r[2]), height: px(r[3]) }); marks.append(m) }
  el.append(marks)
  return { el, marks, moves }
}

export interface Stage {
  /** Every copy's largest width and height, so the frame never jumps. */
  size: { w: number; h: number }
  /** The places that changed, a list for each step. */
  places: Rect[][]
  show(step: number, part: number): void
  look(view: View): void
  mark(on: boolean): void
}
/**
 * Puts the copies in the frame. Each step is drawn the first time it is shown. `marked` gives the places that changed
 * when they are known another way (two pictures are compared by their pixels, not their pieces).
 */
export function stage(doc: Document, copies: Copy[], marked?: Rect[][]): Stage {
  const at = doc.getElementById("at") as HTMLElement
  at.replaceChildren()
  const steps = Math.max(1, copies.length - 1), scenes: (Scene | undefined)[] = []
  const places = marked ?? Array.from({ length: steps }, (_, i) => changedPlaces(copies[i], copies[i + 1]))
  const size = { w: Math.max(...copies.map((c) => c.w)), h: Math.max(...copies.map((c) => c.h)) }
  Object.assign(at.style, { width: px(size.w), height: px(size.h) })
  let on = true, ring = 2
  const paint = (s: Scene) => { s.marks.hidden = !on; for (const m of Array.from(s.marks.children)) Object.assign((m as HTMLElement).style, { boxShadow: `0 0 0 ${ring}px #e8590c, 0 0 0 ${ring * 2}px rgba(232, 89, 12, .28)` }) }
  return {
    size, places,
    show(step, part) {
      const s = (scenes[step] ??= scene(doc, copies[step], copies[step + 1], places[step] ?? [], at))
      scenes.forEach((o) => { if (o) o.el.hidden = o !== s })
      paint(s)
      for (const m of s.moves) m.currentTime = part * MS
    },
    look(v) { at.style.transform = `scale(${v.scale}) translate(${-v.x}px, ${-v.y}px)`; ring = Math.min(6, 2 / v.scale); scenes.forEach((s) => s && paint(s)) },
    mark(show) { on = show; scenes.forEach((s) => s && paint(s)) },
  }
}
