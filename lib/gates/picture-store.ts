/** Reading pictures and changes for a Claude page: lists across the person's projects, and one picture's data. Rules are in picture-source.ts. */
import { sql } from "@/lib/db/client"
import { MAX_HEIGHT, type PictureSource } from "./picture-source"

const iso = (d: string | Date) => new Date(d).toISOString()
/** The largest stored file that is read: uploads are capped at 2 MB (changes) and a few MB (scans). */
const MAX_STORED = 12 * 1024 * 1024

interface ChangeRow {
  id: string; project_id: string; project: string; title: string; why: string; route: string | null; stage: string; build: string | null
  actor: string; created_at: string; verdict: string | null; note: string | null; decided_at: string | null
}

/** Changes in every project this person can open (or one of them), newest first. */
export async function recentChanges(a: { userId: string; projectId: string | null; waiting: boolean; limit: number }) {
  const rows = (await sql`
    SELECT g.id, g.project_id, p.name AS project, g.title, g.why, g.route, g.stage, g.build, g.actor, g.created_at, g.verdict, g.note, g.decided_at
    FROM gate_changes g JOIN projects p ON p.id = g.project_id AND p.deleted_at IS NULL
    WHERE (${a.projectId}::uuid IS NULL OR g.project_id = ${a.projectId}::uuid)
      AND (${a.waiting}::boolean IS FALSE OR g.verdict IS NULL)
      AND (p.user_id = ${a.userId} OR EXISTS (
        SELECT 1 FROM project_collaborators c WHERE c.project_id = p.id AND c.user_id = ${a.userId} AND c.removed_at IS NULL AND c.accepted_at IS NOT NULL))
    ORDER BY g.created_at DESC LIMIT ${a.limit}
  `) as ChangeRow[]
  return rows.map((r) => ({
    id: r.id, title: r.title, why: r.why, projectId: r.project_id, project: r.project, route: r.route, provedOn: r.stage, build: r.build,
    by: r.actor, at: iso(r.created_at), verdict: r.verdict, note: r.note, decidedAt: r.decided_at ? iso(r.decided_at) : null,
  }))
}

interface PictureRow { id: string; source: "scan" | "frame"; kind: string; project_id: string; project: string; place: string; part: string; env: string | null; captured_at: string }

/** Screenshots from Checks and from flows in every project this person can open (or one of them), newest first. */
export async function recentPictures(a: { userId: string; projectId: string | null; limit: number }) {
  const rows = (await sql`
    WITH mine AS (
      SELECT p.id, p.name FROM projects p
      WHERE p.deleted_at IS NULL AND (${a.projectId}::uuid IS NULL OR p.id = ${a.projectId}::uuid)
        AND (p.user_id = ${a.userId} OR EXISTS (
          SELECT 1 FROM project_collaborators c WHERE c.project_id = p.id AND c.user_id = ${a.userId} AND c.removed_at IS NULL AND c.accepted_at IS NOT NULL))
    )
    SELECT * FROM (
      (SELECT i.id, 'scan' AS source, i.kind, i.project_id, m.name AS project, c.route AS place, i.ref_key AS part, c.env, i.captured_at
       FROM gate_images i JOIN mine m ON m.id = i.project_id JOIN gate_checklists c ON c.id = i.checklist_id
       WHERE i.deleted_at IS NULL AND i.kind IN ('view', 'evidence') ORDER BY i.captured_at DESC LIMIT ${a.limit})
      UNION ALL
      (SELECT f.id, 'frame' AS source, f.kind, f.project_id, m.name AS project, d.title AS place, f.step AS part, f.env, f.captured_at
       FROM flow_frames f JOIN mine m ON m.id = f.project_id JOIN documents d ON d.id = f.document_id AND d.deleted_at IS NULL
       WHERE f.deleted_at IS NULL AND f.blob_key IS NOT NULL ORDER BY f.captured_at DESC LIMIT ${a.limit})
    ) x ORDER BY captured_at DESC LIMIT ${a.limit}
  `) as PictureRow[]
  return rows.map((r) => ({ id: r.id, source: r.source, kind: r.kind, projectId: r.project_id, project: r.project, place: r.place, part: r.part, env: r.env, at: iso(r.captured_at) }))
}

/** Where a picture is stored and whose project it belongs to. The caller checks access before reading it. */
export async function findPicture(source: PictureSource, id: string): Promise<{ projectId: string; key: string | null } | null> {
  const rows = (source === "scan"
    ? await sql`SELECT project_id, blob_key AS key FROM gate_images WHERE id = ${id} AND deleted_at IS NULL AND kind <> 'extract'`
    : source === "frame"
      ? await sql`SELECT f.project_id, f.blob_key AS key FROM flow_frames f JOIN documents d ON d.id = f.document_id AND d.deleted_at IS NULL WHERE f.id = ${id} AND f.deleted_at IS NULL`
      : source === "before"
        ? await sql`SELECT project_id, before_key AS key FROM gate_changes WHERE id = ${id}`
        : await sql`SELECT project_id, after_key AS key FROM gate_changes WHERE id = ${id}`) as { project_id: string; key: string | null }[]
  return rows[0] ? { projectId: rows[0].project_id, key: rows[0].key } : null
}

/** One stored picture, made no wider than asked, as WebP. */
export async function readPicture(key: string, width: number): Promise<{ data: string; mimeType: "image/webp"; width: number; height: number }> {
  const { readFromR2 } = await import("@/lib/storage/r2-client")
  const raw = await readFromR2(key, MAX_STORED)
  const sharp = (await import("sharp")).default
  const { data, info } = await sharp(raw, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({ width, height: MAX_HEIGHT, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer({ resolveWithObject: true })
  return { data: data.toString("base64"), mimeType: "image/webp", width: info.width, height: info.height }
}
