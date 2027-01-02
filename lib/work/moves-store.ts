/** The Now view's reads, each across every project the person owns, or one. Rules: moves.ts. Used by lib/mcp/move-tools.ts. */
import { sql } from "@/lib/db/client"
import { glance, type Move } from "@/lib/work/moves"

export interface Where { userId: string; projectId: string | null; since: string }
interface MoveRow { id: string; step_id: string; title: string; project_id: string; project_name: string; from: string; to: string; by: string | null; created_at: string | Date }
interface CardRow {
  id: string; title: string; status: string; claimed_by_id: string | null; project_id: string; project_name: string
  note: string | null; note_by: string | null; note_at: string | Date | null; since: string | Date
}
const iso = (d: string | Date) => new Date(d).toISOString()

/** More than any day has held; a run of tidying must arrive whole to be folded. */
const MOST_MOVES = 1000
/** Cards in progress come first, so a day of tidying notes never pushes one off. */
const MOST_CARDS = 1000

export async function readMoves(w: Where): Promise<Move[]> {
  const rows = (await sql`
    SELECT h.id, h.step_id, s.title, p.id AS project_id, p.name AS project_name,
           h.old_value->>'status' AS "from", h.new_value->>'status' AS "to", h.metadata->>'by' AS "by", h.created_at
      FROM execution_history h
      JOIN project_steps s ON s.id = h.step_id AND s.deleted_at IS NULL
      JOIN projects p ON p.id = s.project_id AND p.deleted_at IS NULL
     WHERE p.user_id = ${w.userId} AND h.event_type = 'status_changed' AND h.created_at > ${w.since}::timestamptz
       AND (${w.projectId}::uuid IS NULL OR p.id = ${w.projectId}::uuid)
     ORDER BY h.created_at DESC
     LIMIT ${MOST_MOVES}
  `) as MoveRow[]
  return rows.map((r) => ({
    id: r.id, cardId: r.step_id, title: r.title, projectId: r.project_id, project: r.project_name,
    from: r.from, to: r.to, at: iso(r.created_at), by: r.by,
  }))
}

/** Cards in progress, and cards somebody wrote on since then whatever column they are in, each with its newest note. */
export async function readActive(w: Where) {
  const rows = (await sql`
    SELECT s.id, s.title, s.status, s.claimed_by_id, COALESCE(s.claimed_at, s.updated_at) AS since, p.id AS project_id, p.name AS project_name,
           n.body AS note, n.author_label AS note_by, n.created_at AS note_at
      FROM project_steps s
      JOIN projects p ON p.id = s.project_id AND p.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT body, author_label, created_at FROM step_comments
         WHERE step_id = s.id AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1) n ON true
     WHERE p.user_id = ${w.userId} AND s.deleted_at IS NULL
       AND (${w.projectId}::uuid IS NULL OR p.id = ${w.projectId}::uuid)
       AND (s.status = 'in-progress' OR n.created_at > ${w.since}::timestamptz)
     ORDER BY (s.status = 'in-progress') DESC, COALESCE(n.created_at, s.updated_at) DESC
     LIMIT ${MOST_CARDS}
  `) as CardRow[]
  return rows.map((r) => ({
    cardId: r.id, title: r.title, column: r.status, heldBy: r.claimed_by_id, projectId: r.project_id, project: r.project_name, since: iso(r.since),
    note: r.note_at ? { text: glance(r.note), by: r.note_by || "owner", at: iso(r.note_at) } : null,
  }))
}
