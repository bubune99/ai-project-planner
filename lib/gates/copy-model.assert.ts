import assert from "node:assert/strict"
import { copiesKey, hidePrivate, parseCopy, parseFrames, safeLook } from "./copy-model"

let n = 0
const ok = (name: string, fn: () => void) => { fn(); n++; console.log("ok ", name) }
const copy = (more: Record<string, unknown> = {}) => ({ w: 100, h: 50, looks: [{ backgroundColor: "rgb(1, 2, 3)" }], images: [], root: { k: "d.a", r: [0, 0, 100, 50], s: 0, t: [[4, 4, 60, 16, "Stock line"]] }, ...more })

ok("a sound copy is read back unchanged", () => assert.deepEqual(parseCopy(copy()), copy()))

ok("only drawing is kept: no scripts, addresses, handlers or unknown fields", () => {
  const c = parseCopy(copy({
    script: "x", looks: [{ backgroundColor: "red", backgroundImage: "url(https://x.test/a.png)", behavior: "url(#x)", position: "fixed", color: "red;background:url(//x)" }],
    images: ["https://x.test/a.png", "data:image/svg+xml;base64,AAAA", "data:image/png;base64,AAAA"],
    root: { k: "d\"><script>", r: [0, 0, 10, 10], s: 0, onclick: "x", href: "https://x.test", c: [{ k: "i", r: [0, 0, 5, 5], s: 0, i: 0 }, { k: "i", r: [0, 0, 5, 5], s: 0, i: 2 }, { k: "g", r: [0, 0, 5, 5], s: 9, v: { box: "0 0 24 24", shapes: [["script", {}], ["path", { d: "M0 0h4", onload: "x", fill: "url(#a)" }]] } }] },
  }))!
  assert.deepEqual(c.looks, [{ backgroundColor: "red" }])
  assert.deepEqual(c.images, ["", "", "data:image/png;base64,AAAA"])
  assert.equal(c.root.k, "d.script".replace(".", "")); assert.deepEqual(Object.keys(c.root).sort(), ["c", "k", "r", "s"])
  assert.equal(c.root.c![0].i, undefined); assert.equal(c.root.c![1].i, 2)
  assert.deepEqual(c.root.c![2], { k: "g", r: [0, 0, 5, 5], s: -1, v: { box: "0 0 24 24", shapes: [["path", { d: "M0 0h4" }]] } })
  assert.equal(JSON.stringify(c).includes("http"), false)
})

ok("a look can be a gradient or a shadow, never an address", () => {
  for (const v of ["linear-gradient(180deg, rgb(1, 2, 3) 0%, rgba(0, 0, 0, 0.5) 100%)", "0px 1px 2px 0px rgba(0, 0, 0, 0.1)", "\"Instrument Sans\", system-ui", "calc(50% + 2px)"]) assert.equal(safeLook(v), v)
  for (const v of ["url(x)", "URL (x)", "red;color:blue", "a}b{", "image-set('a' 1x)", "\\75rl(x)", "var(--x)", "", 4, "a/**/b"]) assert.equal(safeLook(v), null)
})

ok("private details in the words are dotted out, ordinary words and prices are not", () => {
  assert.equal(hidePrivate("Write to ama.k@example.com today"), "Write to ••••••••••••••••• today")
  assert.equal(hidePrivate("Call +1 (804) 555-0142"), "Call •• ••••• ••••••••")
  assert.equal(hidePrivate("4242 4242 4242 4242"), "•••• •••• •••• ••••")
  assert.equal(hidePrivate("key aipp_9f8e7d6c5b4a39281706f5e4").includes("9f8e"), false)
  assert.equal(hidePrivate("t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIi.abc").includes("eyJ"), false)
  for (const s of ["$1,161.60 for 24 pieces", "2026-12-28", "Stock shown is from December 28, 2026", "Build 62661966", "1704 and 500 px", "component-library-documentation"]) assert.equal(hidePrivate(s), s)
  assert.equal(parseCopy(copy({ root: { k: "d", r: [0, 0, 9, 9], s: 0, t: [[0, 0, 9, 9, "a@b.co"]] } }))!.root.t![0][4], "••••••")
})

ok("size is capped, and a copy with nothing to draw is no copy", () => {
  let deep: Record<string, unknown> = { k: "d", r: [0, 0, 1, 1], s: 0, t: [[0, 0, 1, 1, "x"]] }
  for (let i = 0; i < 200; i++) deep = { k: "d", r: [0, 0, 1, 1], s: 0, t: [[0, 0, 1, 1, "x"]], c: [deep] }
  let d = 0; for (let p = parseCopy(copy({ root: deep }))!.root; p.c; p = p.c[0]) d++
  assert.equal(d, 80)
  const many = parseCopy(copy({ root: { k: "d", r: [0, 0, 1, 1], s: 0, c: Array.from({ length: 9000 }, () => ({ k: "p", r: [0, 0, 1, 1], s: 0, t: [[0, 0, 1, 1, "x"]] })) } }))!
  assert.equal(many.root.c!.length, 5999)
  for (const bad of [null, 1, [], {}, copy({ root: null }), copy({ root: { k: "d", r: [0, 0, 1, 1], s: 0 } }), copy({ root: { k: "d", r: ["a", 0, 1, 1], s: 0 } })]) assert.equal(parseCopy(bad), null)
})

ok("a change needs a before and an after; its moments come back in order", () => {
  const f = (side: string, say = "") => ({ side, say, copy: copy() })
  assert.deepEqual(parseFrames([f("after", "b"), f("before", " a  a "), f("after", "c")]).frames.map((x) => `${x.side} ${x.say}`), ["before a a", "after b", "after c"])
  assert.ok(parseFrames([f("before")]).error); assert.ok(parseFrames([]).error); assert.ok(parseFrames("x").error)
  assert.ok(parseFrames(Array.from({ length: 9 }, () => f("before"))).error!.includes("8"))
  assert.ok(parseFrames([f("before"), { side: "after", copy: {} }]).error)
})

ok("whether a change can be watched is read from where its before picture is", () => {
  const p = "gates/53a685c5-cee3-4a28-8552-dc19b4117188/changes/30eef069-d2da-44b8-bc40-96f865a9de86"
  assert.equal(copiesKey(`${p}/before.webp`), `${p}/copies.json.gz`)
  for (const k of [`${p}-before.webp`, `${p}/after.webp`, "", null, "x/before.webp"]) assert.equal(copiesKey(k), null)
})
console.log(`${n} checks passed`)
