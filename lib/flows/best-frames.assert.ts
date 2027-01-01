// npx -y tsx@4.23.15 lib/flows/best-frames.assert.ts
import assert from "node:assert/strict"
import { bestFrames } from "./best-frames"

const f = (id: string, step: string, kind: string, passed: boolean | null = null) => ({ id, step, kind, passed })
const best = bestFrames([f("a", "G1", "screenshot"), f("b", "G1", "mockup"), f("c", "G1", "screenshot", true), f("d", "G1", "screenshot", true), f("e", "G2", "words"), f("g", "G2", "wireframe")])
assert.equal(best.get("G1")!.id, "c", "the newest passing screenshot wins")
assert.equal(best.get("G2")!.id, "g")
assert.equal(best.size, 2)
assert.equal(bestFrames([f("x", "A1", "screenshot"), f("y", "A1", "screenshot")]).get("A1")!.id, "x", "newest when none passed")
console.log("ok   best-frames checks passed")
