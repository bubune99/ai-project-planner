/**
 * Lessons: what a working session wrote down with `gates learned` (far-gates lib-intake.mjs), and how each is sorted.
 *
 * A lesson is filed as a pending agent job titled "Intake: ...". The plugin never hands one to a coding session
 * (owner, 2026-11-16: sorting them is for the platform's own agents), and until 2027-01-01 nothing else read them:
 * over 400 were waiting, none sorted. Being pending jobs, they also filled the list the plugin reads for new work
 * (newest 30), so cards the owner had sent to an agent from the board were never seen.
 *
 * Pure: no database, no clock. Checked in lessons.assert.ts. Reading and writing is lessons-store.ts.
 */

/** What a lesson turned out to be. The first five are the plugin's own kinds. */
export const VERDICTS = ["rule", "question", "check", "method", "taste", "repeat", "nothing"] as const
export type Verdict = (typeof VERDICTS)[number]

/** Verdicts that claim the lesson now lives somewhere: where must be said, or the lesson is lost again. */
const NEEDS_PLACE: readonly Verdict[] = ["rule", "question", "check", "method", "taste", "repeat"]

/** The same title test the plugin uses to leave lessons out (far-gates lib-mail.mjs isIntake). */
export const LESSON_TITLE = "Intake:"
export const isLesson = (title: string | null | undefined): boolean => String(title ?? "").startsWith(LESSON_TITLE)

export interface Lesson { what: string; why: string | null; raisedAt: string | null; belongs: string | null; guess: string | null }

const line = (text: string, label: string): string | null => {
  const at = text.split("\n").find((l) => l.startsWith(`**${label}:**`))
  return at ? at.slice(label.length + 5).trim() || null : null
}

/** A lesson's parts, read from the text the plugin writes. Text in another shape is kept whole as what was learned. */
export function readLesson(title: string, description: string | null | undefined): Lesson {
  const text = String(description ?? "")
  const fromTitle = title.startsWith(LESSON_TITLE) ? title.slice(LESSON_TITLE.length).trim() : title
  const guess = /^([a-z]+)\b/.exec(line(text, "The working agent's guess at what it is") ?? "")?.[1] ?? null
  return {
    what: line(text, "What was missing or learned") ?? (text.trim() || fromTitle),
    why: line(text, "Why it was expected, or how it was seen"),
    raisedAt: line(text, "Raised at"),
    belongs: line(text, "Belongs to"),
    guess: guess && (VERDICTS as readonly string[]).includes(guess) ? guess : null,
  }
}

export interface Sorting { lessonIds: string[]; verdict: Verdict; filedAs?: string; note: string }

/** What is wrong with a sorting, in words, or "" when it will do. */
export function sortingProblem(s: Sorting): string {
  if (!s.lessonIds.length) return "Name at least one lesson"
  if (new Set(s.lessonIds).size !== s.lessonIds.length) return "The same lesson is named twice"
  if (!VERDICTS.includes(s.verdict)) return `verdict is one of ${VERDICTS.join(", ")}`
  if (NEEDS_PLACE.includes(s.verdict) && !s.filedAs?.trim()) {
    return s.verdict === "repeat"
      ? "Say what it repeats in filedAs: the statement's name, or the other lesson's id"
      : "Say where it now lives in filedAs: the statement, check file, playbook or card. A lesson filed nowhere is lost again"
  }
  if (s.note.trim().length < 12) return "Say why in note, in a sentence"
  return ""
}

/** How many lessons wait, per project, most first. */
export function countByProject(rows: readonly { project: string | null }[]): { project: string; count: number }[] {
  const n = new Map<string, number>()
  for (const r of rows) { const p = r.project ?? "No project"; n.set(p, (n.get(p) ?? 0) + 1) }
  return [...n].map(([project, count]) => ({ project, count })).sort((a, b) => b.count - a.count || a.project.localeCompare(b.project))
}
