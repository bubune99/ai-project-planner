/** Run: npx -y tsx@4.23.15 lib/work/moves.assert.ts */
import { BATCH_SIZE, foldMoves, glance, sinceTime, type Move } from "./moves"

let bad = 0, n = 0
const is = (what: string, got: unknown, want: unknown) => {
  n++
  if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.error(`FAIL ${what}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`) }
}
const T = Date.parse("2027-01-02T12:00:00.000Z")
const mv = (id: string, sec: number, over: Partial<Move> = {}): Move =>
  ({ id, cardId: `c-${id}`, title: id, projectId: "p", project: "P", from: "pending", to: "in-progress", at: new Date(T + sec * 1000).toISOString(), by: null, ...over })

is("nothing moved", foldMoves([]), { moves: [], batches: [] })
is("newest first", foldMoves([mv("a", 0), mv("b", 60)]).moves.map((m) => m.id), ["b", "a"])

const run = (size: number, gap = 1, over: Partial<Move> = {}) => Array.from({ length: size }, (_, i) => mv(`r${i}`, i * gap, { from: "requested", to: "closed", ...over }))
is("one short of a batch stays single", foldMoves(run(BATCH_SIZE - 1)).moves.length, BATCH_SIZE - 1)
const folded = foldMoves([...run(30), mv("real", 15)])
is("a run becomes one line", folded.batches.map((b) => [b.from, b.to, b.count]), [["requested", "closed", 30]])
is("real work inside the run still shows", folded.moves.map((m) => m.id), ["real"])
is("a batch keeps its first and last time", [folded.batches[0].from_at, folded.batches[0].to_at], [new Date(T).toISOString(), new Date(T + 29_000).toISOString()])
is("slow moves are work, not a batch", foldMoves(run(8, 60)).batches.length, 0)
is("two runs far apart are two batches", foldMoves([...run(6), ...run(6).map((m) => ({ ...m, id: `z${m.id}`, at: new Date(Date.parse(m.at) + 3_600_000).toISOString() }))]).batches.length, 2)
is("two projects never share a batch", foldMoves([...run(3), ...run(3, 1, { projectId: "q" })]).batches.length, 0)
const given = [mv("a", 0), mv("b", 60)]
foldMoves(given)
is("the list given is left alone", given.map((m) => m.id), ["a", "b"])

const now = new Date(T)
is("a day back by default", sinceTime(undefined, now), "2027-01-01T12:00:00.000Z")
is("the time asked for", sinceTime("2027-01-02T09:00:00Z", now), "2027-01-02T09:00:00.000Z")
is("never past two weeks", sinceTime("2020-01-01", now), "2026-12-19T12:00:00.000Z")
is("not a time", sinceTime("yesterday-ish", now), null)

is("no note", glance("  \n "), null)
is("a short note on one line", glance("Done.\n\nSeen live."), "Done. Seen live.")
const long = glance("word ".repeat(200))!
is("a long note ends at a word", [long.length <= 281, long.endsWith("word…")], [true, true])

console.log(bad ? `${bad} of ${n} failed` : `${n}/${n} pass`)
process.exit(bad ? 1 : 0)
