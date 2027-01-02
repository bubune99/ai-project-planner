/**
 * The Now page (/now): which moves are worth a row, where each card stands on the rail, and which cards count as being
 * worked on. The owner chose the view on the "Project planner live" page, 2027-01-02: "Yes, build it like that page,
 * with who moved it" (card b3488286).
 *
 * Pure: the time now is passed in. Checked in now-view.assert.ts.
 */
import type { Move } from "./moves"

/** The five stops on the rail, left to right. */
export const STOPS = ["Requests", "Up next", "In progress", "Blocked", "Done"] as const
const STOP: Record<string, number> = { requested: 0, pending: 1, "in-progress": 2, blocked: 3, completed: 4, closed: 4 }
const LABEL: Record<string, string> = {
  requested: "Requests", pending: "Up next", "in-progress": "In progress", blocked: "Blocked", completed: "Done", closed: "Closed", paused: "Paused", failed: "Failed",
}
/** A column's place on the rail; null for one the rail does not show (Paused, a project's own columns). */
export const stopOf = (column: string): number | null => STOP[column] ?? null
export const columnLabel = (column: string): string => LABEL[column] ?? column.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase())

export interface MoveRow {
  key: string; title: string; projectId: string; project: string
  /** The cards this row stands for: one, or several finished together. */
  cardIds: string[]
  /** Every column passed, oldest first. */
  path: string[]
  at: string; by: string | null
}

const HOUR = 3_600_000
/** Cards of one project finished this close together are one piece of work being put away. */
const TOGETHER_MS = 4 * 60_000
const TOGETHER_SIZE = 3
export const MOST_ROWS = 8
const SEVERAL = "several agents"

const time = (at: string) => Date.parse(at)

/** How many cards were put on pause and are still there: one line of text, not a row each. */
export function pausedIn(moves: readonly Move[]): number {
  const last = new Map<string, Move>()
  for (const m of moves) if (!last.has(m.cardId) || time(m.at) > time(last.get(m.cardId)!.at)) last.set(m.cardId, m)
  return [...last.values()].filter((m) => m.to === "paused").length
}

/** One row per card with the whole way it went, and one row for several cards of a project finished together. */
export function rowsOf(moves: readonly Move[], most = MOST_ROWS): MoveRow[] {
  const byCard = new Map<string, Move[]>()
  for (const m of [...moves].sort((a, b) => time(a.at) - time(b.at))) byCard.set(m.cardId, [...(byCard.get(m.cardId) ?? []), m])

  const cards: MoveRow[] = []
  for (const [cardId, list] of byCard) {
    const last = list[list.length - 1]
    const path = [list[0].from, ...list.map((m) => m.to)].filter((c, i, all) => c !== all[i - 1])
    // Moved and put back where it was: nothing changed for a person looking at the board.
    if (path.length < 2 || path[0] === path[path.length - 1] || last.to === "paused") continue
    cards.push({ key: cardId, title: last.title, projectId: last.projectId, project: last.project, cardIds: [cardId], path, at: last.at, by: last.by })
  }

  const finished = (r: MoveRow) => stopOf(r.path[r.path.length - 1]) === 4
  const rows = cards.filter((r) => !finished(r))
  const runs = new Map<string, MoveRow[][]>()
  for (const r of cards.filter(finished).sort((a, b) => time(a.at) - time(b.at))) {
    const list = runs.get(r.projectId) ?? []
    const run = list[list.length - 1]
    if (run && time(r.at) - time(run[run.length - 1].at) <= TOGETHER_MS) run.push(r)
    else list.push([r])
    runs.set(r.projectId, list)
  }
  for (const run of [...runs.values()].flat()) {
    if (run.length < TOGETHER_SIZE) { rows.push(...run); continue }
    const last = run[run.length - 1], who = new Set(run.map((r) => r.by)), starts = new Set(run.map((r) => r.path[0]))
    rows.push({
      ...last, key: `together-${run[0].key}`, title: `${run.length} cards finished together`, cardIds: run.map((r) => r.key),
      path: starts.size === 1 ? [run[0].path[0], "completed"] : ["completed"], by: who.size === 1 ? last.by : who.has(null) ? null : SEVERAL,
    })
  }
  return rows.sort((a, b) => time(b.at) - time(a.at)).slice(0, most)
}

/** "Moved by you", "by claude-code"; nothing when the planner did not keep a name. */
export const moverLabel = (by: string | null): string | null => (!by ? null : by === "owner" ? "you" : by)

/** A project's name without what follows it in brackets or after a dash: the Now page names it on every line. */
export const shortProject = (name: string): string => name.split(/ \(| — |: /)[0].trim() || name

/** Where on its way a card already stood when last looked at, so a new move plays from there. 0 when that is not known. */
export const stoodAt = (before: readonly string[] | undefined, path: readonly string[]): number =>
  before && before.length < path.length && before.every((c, i) => c === path[i]) ? before.length - 1 : 0

/** The move in words, for a screen reader and for a column the rail does not show. */
export const pathWords = (path: readonly string[]): string => path.map(columnLabel).join(" to ")

export interface ActiveCard {
  cardId: string; title: string; column: string; heldBy: string | null; projectId: string; project: string; since: string
  note: { text: string | null; by: string; at: string } | null
}

/** When something last happened on the card. */
export const lastSign = (c: ActiveCard): number => Math.max(time(c.since), c.note ? time(c.note.at) : 0)

/** Cards in progress with a sign of life in the last day, and those without one: marked in progress, but quiet. */
export function splitWorking(cards: readonly ActiveCard[], now: Date): { live: ActiveCard[]; quiet: ActiveCard[] } {
  const sorted = cards.filter((c) => c.column === "in-progress").sort((a, b) => lastSign(b) - lastSign(a))
  const alive = (c: ActiveCard) => now.getTime() - lastSign(c) < 24 * HOUR
  return { live: sorted.filter(alive), quiet: sorted.filter((c) => !alive(c)) }
}

const RUN = 5
const RUN_GAP_MS = 10_000
/**
 * Cards somebody wrote on that are in no agent's hands: the newest one of each project. A run of notes by one author
 * seconds apart is tidying and is left out, and so are finished cards.
 */
export function writtenOn(cards: readonly ActiveCard[], most = 4): ActiveCard[] {
  const noted = cards.filter((c) => c.column !== "in-progress" && c.note).sort((a, b) => time(a.note!.at) - time(b.note!.at))
  const single: ActiveCard[] = []
  const authors = new Map<string, ActiveCard[]>()
  for (const c of noted) authors.set(c.note!.by, [...(authors.get(c.note!.by) ?? []), c])
  for (const list of authors.values()) {
    let run: ActiveCard[] = []
    const close = () => { if (run.length < RUN) single.push(...run); run = [] }
    for (const c of list) {
      if (run.length && time(c.note!.at) - time(run[run.length - 1].note!.at) > RUN_GAP_MS) close()
      run.push(c)
    }
    close()
  }
  const seen = new Set<string>()
  return single
    .filter((c) => stopOf(c.column) !== 4)
    .sort((a, b) => time(b.note!.at) - time(a.note!.at))
    .filter((c) => !seen.has(c.projectId) && !!seen.add(c.projectId))
    .slice(0, most)
}

/** The line on top of the page. */
export function headline(a: { live: number; finished: number; week: boolean }): string {
  const cards = (n: number) => `${n} card${n === 1 ? "" : "s"}`
  return `${a.live ? cards(a.live) : "No card"} being worked on, ${a.finished} finished ${a.week ? "this week" : "in the last day"}.`
}
/** How many cards the rows say were finished. */
export const finishedIn = (rows: readonly MoveRow[]): number => rows.filter((r) => stopOf(r.path[r.path.length - 1]) === 4).reduce((n, r) => n + r.cardIds.length, 0)
