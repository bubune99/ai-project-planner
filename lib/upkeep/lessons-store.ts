/**
 * Lessons: SQL only. Rules in lessons.ts (pure, asserted). A lesson is an agent_jobs row, so no table was added:
 * sorting one completes the job and keeps the verdict in its result. Nothing is deleted.
 */
import { sql } from "@/lib/db/client"
import { LESSON_TITLE, countByProject, readLesson, sortingProblem, type Sorting } from "./lessons"

const LIKE = `${LESSON_TITLE}%`

/** Lessons nobody has sorted, oldest first, in full, with how many wait in all. */
export async function waitingLessons(userId: string, a: { projectId?: string; limit?: number; offset?: number } = {}) {
  const project = a.projectId ?? null
  const all = (await sql`
    SELECT p.name AS project FROM agent_jobs j LEFT JOIN projects p ON p.id::text = j.input->>'projectId'
     WHERE j.created_by = ${userId} AND j.status = 'pending' AND j.title LIKE ${LIKE}
       AND (${project}::text IS NULL OR j.input->>'projectId' = ${project})
  `) as { project: string | null }[]
  const rows = (await sql`
    SELECT j.id, j.title, j.description, j.created_at, p.name AS project
      FROM agent_jobs j LEFT JOIN projects p ON p.id::text = j.input->>'projectId'
     WHERE j.created_by = ${userId} AND j.status = 'pending' AND j.title LIKE ${LIKE}
       AND (${project}::text IS NULL OR j.input->>'projectId' = ${project})
     ORDER BY j.created_at, j.id
     LIMIT ${a.limit ?? 50} OFFSET ${a.offset ?? 0}
  `) as { id: string; title: string; description: string | null; created_at: string; project: string | null }[]
  return {
    waiting: all.length,
    byProject: countByProject(all),
    lessons: rows.map((r) => ({ id: r.id, project: r.project, learnedAt: r.created_at, ...readLesson(r.title, r.description) })),
  }
}

/** Records what these lessons turned out to be. Only the caller's own waiting lessons change; the rest are named back. */
export async function sortLessons(userId: string, s: Sorting, by: string) {
  const problem = sortingProblem(s)
  if (problem) throw new Error(problem)
  const result = { lesson: { verdict: s.verdict, filedAs: s.filedAs?.trim() || null, note: s.note.trim(), by } }
  const rows = (await sql`
    UPDATE agent_jobs SET status = 'completed', result = ${JSON.stringify(result)}::jsonb, completed_at = NOW(), updated_at = NOW()
     WHERE id = ANY(${s.lessonIds}::uuid[]) AND created_by = ${userId} AND status = 'pending' AND title LIKE ${LIKE}
    RETURNING id
  `) as { id: string }[]
  const done = new Set(rows.map((r) => r.id))
  return { sorted: rows.length, notSorted: s.lessonIds.filter((id) => !done.has(id)) }
}
