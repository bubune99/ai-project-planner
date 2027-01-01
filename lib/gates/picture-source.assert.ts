/* Run: npx -y tsx@4.23.15 lib/gates/picture-source.assert.ts */
import { DEFAULT_WIDTH, listLimit, pictureProblem, pictureWidth } from "./picture-source"

let pass = 0, fail = 0
const eq = (n: string, g: unknown, w: unknown) => { if (g === w) pass++; else { fail++; console.error(`FAIL ${n}: got ${String(g)}, want ${String(w)}`) } }
const id = "4b3f63f6-aaf0-4ca5-8a97-ef39db151a29"

eq("no width asked", pictureWidth(), DEFAULT_WIDTH)
eq("not a number", pictureWidth(NaN), DEFAULT_WIDTH)
eq("a phone width is kept", pictureWidth(640), 640)
eq("a fraction is rounded", pictureWidth(640.4), 640)
eq("never tiny", pictureWidth(-5), 120)
eq("never huge", pictureWidth(99999), 1600)
eq("list default", listLimit(), 30)
eq("list at least one", listLimit(0), 1)
eq("list at most 100", listLimit(5000), 100)
eq("a good request", pictureProblem("before", id), null)
eq("an unknown source", pictureProblem("blob", id), "source is one of: scan, frame, before, after")
eq("an id of the wrong shape reads as not found", pictureProblem("scan", "gates/x.png"), "Picture not found or access denied")

console.log(`picture-source.assert: ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
