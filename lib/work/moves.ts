/**
 * What moved on the board, for the Now view (card b3488286). Owner, 2027-01-02: "I want a way that I can actually see
 * task movement, something that's actually in progress and whatnot a lot easier."
 *
 * A move is a row the database saves by itself when a card changes column (execution_history, status_changed).
 * Tidying many cards at once would bury the real work, so a run of the same move in one project, seconds apart,
 * becomes one batch. Pure; checked in moves.assert.ts. SQL: moves-store.ts.
 */
export interface Move {
  id: string; cardId: string; title: string; projectId: string; project: string
  from: string; to: string; at: string
  /** Who moved it: "owner" or an agent's name. Null for moves from before names were kept (migration 091). */
  by: string | null
}
export interface Batch { projectId: string; project: string; from: string; to: string; count: number; from_at: string; to_at: string }

/** A run this long, each move this close to the one before, is tidying and not work. */
export const BATCH_SIZE = 5
export const BATCH_GAP_MS = 10_000

const keyOf = (m: Move) => `${m.projectId}|${m.from}|${m.to}`
const time = (m: Move) => Date.parse(m.at)

/** Splits moves into the ones to show, newest first, and the runs to show as one line each, newest first. */
export function foldMoves(moves: readonly Move[]): { moves: Move[]; batches: Batch[] } {
  const groups = new Map<string, Move[]>()
  for (const m of moves) groups.set(keyOf(m), [...(groups.get(keyOf(m)) ?? []), m])

  const single: Move[] = [], batches: Batch[] = []
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => time(a) - time(b))
    let run: Move[] = []
    const close = () => {
      if (run.length >= BATCH_SIZE) {
        const first = run[0], last = run[run.length - 1]
        batches.push({ projectId: first.projectId, project: first.project, from: first.from, to: first.to, count: run.length, from_at: first.at, to_at: last.at })
      } else single.push(...run)
      run = []
    }
    for (const m of sorted) {
      if (run.length && time(m) - time(run[run.length - 1]) > BATCH_GAP_MS) close()
      run.push(m)
    }
    close()
  }
  return {
    moves: single.sort((a, b) => time(b) - time(a)),
    batches: batches.sort((a, b) => Date.parse(b.to_at) - Date.parse(a.to_at)),
  }
}

const HOUR = 3_600_000
export const DEFAULT_HOURS = 24
export const MAX_DAYS = 14

/** Where to start reading: the time asked for, a day back when none is given, never more than two weeks. Null: not a time. */
export function sinceTime(given: string | undefined, now: Date): string | null {
  if (!given) return new Date(now.getTime() - DEFAULT_HOURS * HOUR).toISOString()
  const t = Date.parse(given)
  if (Number.isNaN(t)) return null
  return new Date(Math.max(t, now.getTime() - MAX_DAYS * 24 * HOUR)).toISOString()
}

/** The start of a note on one line, for a glance; the whole note is on the card. */
export function glance(note: string | null, max = 280): string | null {
  const s = (note ?? "").replace(/\s+/g, " ").trim()
  if (!s) return null
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40)).trimEnd()}…`
}
