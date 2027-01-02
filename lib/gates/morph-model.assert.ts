import assert from "node:assert/strict"
import type { Copy, Piece, Rect } from "./copy-model"
import { around, changedPlaces, merge, pairUp, stepAt, viewFor } from "./morph-model"

let n = 0
const ok = (name: string, fn: () => void) => { fn(); n++; console.log("ok ", name) }
const P = (k: string, r: Rect, words = "", c: Piece[] = [], s = 0): Piece => ({ k, r, s, ...(words ? { t: [[0, 0, r[2], 16, words]] as Piece["t"] } : {}), ...(c.length ? { c } : {}) })
const C = (root: Piece, h = 300): Copy => ({ w: 200, h, looks: [{}, { backgroundColor: "white" }], images: [], root })
const names = (m: Map<Piece, Piece>) => [...m].map(([a, b]) => `${a.t?.[0][4] ?? a.k}>${b.t?.[0][4] ?? b.k}`)

ok("a piece slipped in between does not shift the pairs after it", () => {
  const a = P("root", [0, 0, 200, 90], "", [P("li", [0, 0, 200, 30], "One"), P("li", [0, 30, 200, 30], "Two"), P("li", [0, 60, 200, 30], "Three")])
  const b = P("root", [0, 0, 200, 120], "", [P("li", [0, 0, 200, 30], "One"), P("li", [0, 30, 200, 30], "New"), P("li", [0, 60, 200, 30], "Two"), P("li", [0, 90, 200, 30], "Three")])
  assert.deepEqual(names(pairUp(a, b)), ["root>root", "One>One", "Two>Two", "Three>Three"])
  assert.deepEqual(changedPlaces(C(a), C(b)), [[0, 28, 200, 20]], "only the new one is marked, close around its words, not the two that moved down")
})

ok("words that changed stay the same piece; a row that moved is followed", () => {
  const a = P("root", [0, 0, 200, 90], "", [P("p", [0, 0, 200, 20], "0 favorites"), P("li", [0, 30, 200, 30], "A"), P("li", [0, 60, 200, 30], "B")])
  const b = P("root", [0, 0, 200, 90], "", [P("p", [0, 0, 200, 20], "It didn't go through"), P("li", [0, 30, 200, 30], "B"), P("li", [0, 60, 200, 30], "A")])
  assert.deepEqual(names(pairUp(a, b)).sort(), ["0 favorites>It didn't go through", "A>A", "B>B", "root>root"])
  assert.deepEqual(changedPlaces(C(a), C(b)), [[0, 0, 200, 20]])
})

ok("new looks are marked once, where they are; the same copy marks nothing", () => {
  const a = P("root", [0, 0, 200, 90], "", [P("box", [10, 10, 100, 40], "", [P("p", [5, 5, 50, 20], "Stock")])])
  const b = P("root", [0, 0, 200, 90], "", [P("box", [10, 10, 100, 40], "", [P("p", [5, 5, 50, 20], "Stock now")], 1)])
  assert.deepEqual(changedPlaces(C(a), C(b)), [[10, 10, 100, 40]])
  assert.deepEqual(changedPlaces(C(a), C(a)), [])
})

ok("a wide row with no color of its own is marked around its words; a colored one whole", () => {
  const a = P("root", [0, 0, 200, 200], "", []), line = (s: number): Piece => ({ k: "p", r: [0, 100, 200, 30], s, t: [[20, 5, 60, 16, "Saved."]] })
  assert.deepEqual(changedPlaces(C(a), C(P("root", [0, 0, 200, 200], "", [line(0)]))), [[16, 103, 68, 20]])
  assert.deepEqual(changedPlaces(C(a), C(P("root", [0, 0, 200, 200], "", [line(1)]))), [[0, 100, 200, 30]])
})

ok("something that went is marked where it was", () => {
  const a = P("root", [0, 0, 200, 200], "", [P("p", [0, 0, 100, 20], "Keep"), P("bar", [0, 150, 200, 40], "1 favorite")]), b = P("root", [0, 0, 200, 200], "", [P("p", [0, 0, 100, 20], "Keep")])
  assert.deepEqual(changedPlaces(C(a), C(b)), [[0, 148, 200, 20]])
})

ok("places that touch become one", () => {
  assert.deepEqual(merge([[0, 0, 10, 10], [12, 0, 10, 10], [100, 100, 5, 5]]), [[0, 0, 22, 10], [100, 100, 5, 5]])
  assert.equal(around([]), null)
})

ok("all of it is shown when it can be read; else close up on the change, which is in view", () => {
  assert.deepEqual(viewFor({ w: 360, h: 500 }, [10, 400, 300, 40], { w: 380, h: 600 }), { x: 0, y: 0, w: 360, h: 500, scale: 1, close: false })
  const v = viewFor({ w: 1400, h: 900 }, [900, 700, 260, 50], { w: 380, h: 560 })
  assert.equal(v.close, true); assert.ok(v.scale >= 0.62 && v.scale <= 1)
  assert.ok(v.x <= 900 && v.x + v.w >= 1160, "the change is in view sideways"); assert.ok(v.y <= 700 && v.y + v.h >= 750, "and up and down")
  assert.ok(v.x >= 0 && v.x + v.w <= 1400.01 && v.y >= 0 && v.y + v.h <= 900.01)
  assert.ok(v.w * v.scale <= 380.01)
  assert.equal(viewFor({ w: 1400, h: 900 }, [900, 700, 260, 50], { w: 380, h: 560 }, true).close, false)
  assert.equal(viewFor({ w: 1400, h: 900 }, null, { w: 380, h: 560 }).close, false)
  const wide = viewFor({ w: 1400, h: 900 }, [0, 10, 1400, 50], { w: 380, h: 560 })
  assert.equal(wide.x, 0); assert.ok(wide.y <= 10)
})

ok("a time on the whole way is a step and how far through it", () => {
  assert.deepEqual(stepAt(0, 3), { step: 0, part: 0 }); assert.deepEqual(stepAt(0.5, 2), { step: 1, part: 0 })
  assert.deepEqual(stepAt(1, 3), { step: 2, part: 1 }); assert.deepEqual(stepAt(2, 1), { step: 0, part: 1 })
})
console.log(`${n} checks passed`)
