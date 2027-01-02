/** Checks for now-view.ts and mover.ts. Run: npx -y tsx@4.23.15 lib/work/now-view.assert.ts */
import assert from "node:assert/strict"
import type { Move } from "./moves"
import { moverName } from "./mover"
import { columnLabel, finishedIn, headline, moverLabel, pausedIn, rowsOf, shortProject, splitWorking, stoodAt, stopOf, writtenOn, type ActiveCard } from "./now-view"

let passed = 0
const check = (name: string, run: () => void) => { run(); passed++; console.log(`ok ${name}`) }
const T0 = Date.parse("2027-01-02T12:00:00Z")
const at = (min: number) => new Date(T0 + min * 60_000).toISOString()
const move = (cardId: string, from: string, to: string, min: number, x: Partial<Move> = {}): Move =>
  ({ id: `${cardId}${min}`, cardId, title: `Card ${cardId}`, projectId: "p", project: "P", from, to, at: at(min), by: null, ...x })

check("a card that moved twice is one row with its whole way", () => {
  const [r, ...rest] = rowsOf([move("a", "in-progress", "completed", 9, { by: "owner" }), move("a", "pending", "in-progress", 1, { by: "bot" })])
  assert.equal(rest.length, 0)
  assert.deepEqual(r.path, ["pending", "in-progress", "completed"])
  assert.equal(r.by, "owner")
})
check("a card put back where it was is no row", () => assert.equal(rowsOf([move("a", "pending", "blocked", 1), move("a", "blocked", "pending", 2)]).length, 0))
check("three of a project finished within minutes are one row; two are two", () => {
  const three = ["a", "b", "c"].map((c, i) => move(c, "pending", "completed", i, { by: "bot" }))
  const [r, ...rest] = rowsOf(three)
  assert.equal(rest.length, 0); assert.equal(r.title, "3 cards finished together"); assert.deepEqual(r.path, ["pending", "completed"]); assert.equal(r.by, "bot")
  assert.equal(rowsOf(three.slice(0, 2)).length, 2)
  assert.equal(finishedIn([r]), 3)
})
check("cards finished together from different columns claim no start, and mixed movers are several", () => {
  const [r] = rowsOf([move("a", "pending", "completed", 0, { by: "x" }), move("b", "blocked", "completed", 1, { by: "y" }), move("c", "pending", "completed", 2, { by: "x" })])
  assert.deepEqual(r.path, ["completed"]); assert.equal(r.by, "several agents")
})
check("another project's cards are not mixed in", () => assert.equal(rowsOf(["a", "b", "c"].map((c, i) => move(c, "pending", "completed", i, { projectId: c }))).length, 3))
check("newest first, and no more than asked", () => assert.deepEqual(rowsOf([move("a", "pending", "blocked", 1), move("b", "pending", "blocked", 2), move("c", "pending", "blocked", 3)], 2).map((r) => r.key), ["c", "b"]))
check("a column the rail does not show has no stop but has words", () => { assert.equal(stopOf("paused"), null); assert.equal(columnLabel("in-review"), "In review") })

const card = (id: string, x: Partial<ActiveCard> = {}): ActiveCard => ({ cardId: id, title: id, column: "in-progress", heldBy: null, projectId: id, project: id, since: at(0), note: null, ...x })
const note = (min: number, by = "bot") => ({ text: "n", by, at: at(min) })
check("a card in progress is quiet after a day without a move or a note", () => {
  const day = 24 * 60
  const { live, quiet } = splitWorking([card("old", { since: at(-2 * day) }), card("noted", { since: at(-2 * day), note: note(-5) }), card("new")], new Date(T0))
  assert.deepEqual(live.map((c) => c.cardId), ["new", "noted"]); assert.deepEqual(quiet.map((c) => c.cardId), ["old"])
})
check("notes: newest of each project, no tidying run, nothing finished", () => {
  const run = [0, 1, 2, 3, 4].map((i) => card(`t${i}`, { column: "pending", note: { text: "n", by: "tidy", at: new Date(T0 + i * 1000).toISOString() } }))
  const out = writtenOn([...run, card("a", { column: "pending", projectId: "p", note: note(1) }), card("b", { column: "blocked", projectId: "p", note: note(9) }), card("c", { column: "completed", note: note(9) }), card("d")])
  assert.deepEqual(out.map((c) => c.cardId), ["b"])
})
check("a card put on pause is counted, not a row; one taken up again is a row", () => {
  const m = [move("a", "requested", "paused", 1), move("b", "requested", "paused", 1), move("b", "paused", "pending", 2)]
  assert.equal(pausedIn(m), 1); assert.deepEqual(rowsOf(m).map((r) => r.key), ["b"])
})
check("a project's short name", () => { assert.equal(shortProject("Planner (Mission Control)"), "Planner"); assert.equal(shortProject("(Odd"), "(Odd") })
check("a new move plays from where the card stood", () => { assert.equal(stoodAt(["a", "b"], ["a", "b", "c"]), 1); assert.equal(stoodAt(undefined, ["a", "b"]), 0); assert.equal(stoodAt(["x", "b"], ["a", "b", "c"]), 0) })
check("the line on top", () => {
  assert.equal(headline({ live: 1, finished: 3, week: false }), "1 card being worked on, 3 finished in the last day.")
  assert.equal(headline({ live: 0, finished: 0, week: true }), "No card being worked on, 0 finished this week.")
})
check("who moved it: the owner's own session, never an agent in it", () => {
  assert.equal(moverName({ session: true }), "owner")
  assert.equal(moverName({ session: true, agent: true, by: "bot" }), "bot")
  assert.equal(moverName({ by: " ", holder: "holder" }), "holder")
  assert.equal(moverName({}), "agent")
  assert.equal(moverName({ by: "x".repeat(200) }).length, 80)
  assert.equal(moverLabel("owner"), "you"); assert.equal(moverLabel(null), null)
})
console.log(`${passed} passed`)
