/** Which picture carries each card on the Now page: the change its own notes name by build, else its project's newest. */
import { sql } from "@/lib/db/client"
import type { PictureSource } from "@/lib/gates/picture-source"

export interface CardPicture { source: PictureSource; id: string; at: string; own: boolean }
interface Row { key: string; id: string; created_at: string | Date }
const toMap = (rows: Row[], source: PictureSource, own: boolean) =>
  new Map<string, CardPicture>(rows.map((r) => [r.key, { source, id: r.id, at: new Date(r.created_at).toISOString(), own }]))

/** Pictures by card id. The caller passes only cards the person may see; a card with nothing to show is left out. */
export async function picturesFor(cards: readonly { cardId: string; projectId: string }[]): Promise<Record<string, CardPicture>> {
  if (!cards.length) return {}
  const ids = [...new Set(cards.map((c) => c.cardId))], projects = [...new Set(cards.map((c) => c.projectId))]
  const [own, changes, scans] = (await Promise.all([
    sql`
      SELECT DISTINCT ON (s.id) s.id AS key, g.id, g.created_at
        FROM project_steps s JOIN gate_changes g ON g.project_id = s.project_id AND length(g.build) >= 7
       WHERE s.id = ANY(${ids}::uuid[])
         AND (position(left(g.build, 7) in COALESCE(s.description, '')) > 0 OR EXISTS (
           SELECT 1 FROM step_comments c WHERE c.step_id = s.id AND c.deleted_at IS NULL AND position(left(g.build, 7) in c.body) > 0))
       ORDER BY s.id, g.created_at DESC`,
    sql`SELECT DISTINCT ON (project_id) project_id AS key, id, created_at FROM gate_changes WHERE project_id = ANY(${projects}::uuid[]) ORDER BY project_id, created_at DESC`,
    sql`
      SELECT DISTINCT ON (project_id) project_id AS key, id, captured_at AS created_at FROM gate_images
       WHERE project_id = ANY(${projects}::uuid[]) AND deleted_at IS NULL AND kind = 'view' ORDER BY project_id, captured_at DESC`,
  ])) as Row[][]
  const mine = toMap(own, "after", true), change = toMap(changes, "after", false), scan = toMap(scans, "scan", false)
  const out: Record<string, CardPicture> = {}
  for (const c of cards) {
    const p = mine.get(c.cardId) ?? change.get(c.projectId) ?? scan.get(c.projectId)
    if (p) out[c.cardId] = p
  }
  return out
}
