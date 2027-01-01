/*
 * Inbox — questions agents ask the owner, answered from /inbox.
 *
 * A question is an agent_jobs row created straight into 'awaiting-unlock', with
 * input = { kind: "question", options, context, projectId, stepId }. No schema
 * change: options live in the existing input JSON, the answer in unlock_note
 * and result. Legacy unlocks (a running job paused via request_unlock) show up
 * too, as option-less cards. A question asked about a card (stepId) holds that card: see lib/work/question-hold.ts.
 *
 * Pure: no React, no SQL, no clock. Assertions in lib/inbox.assert.ts.
 */

export const MAX_OPTIONS = 6
const MAX_OPTION_LEN = 120
const MAX_QUESTION_LEN = 2000
const MAX_CONTEXT_LEN = 4000
const MAX_REPLY_LEN = 4000

export type InboxKind = "question" | "unlock"

export interface QuestionJobInput {
  kind: "question"
  options: string[]
  context: string | null
  projectId: string | null
  stepId: string | null
  /** The People and flows use case (its id) this question holds up: its gaps are the owner's while it is open. */
  useCase?: string | null
  /** More use cases the same question holds up. */
  useCases?: string[]
  /**
   * A review question: the option that means "these use cases are right". Answering exactly that marks every use case
   * the question names reviewed, as the owner's own act (owner, 2026-12-07, question 3544f392: "Build card 7d414c29 so
   * an inbox yes like mine marks them").
   */
  reviewYes?: string
}

export interface InboxItem {
  id: string
  kind: InboxKind
  question: string
  options: string[]
  context: string | null
  projectId: string | null
  projectName: string | null
  stepId: string | null
  /** The title of the card this question holds up, when it has one. Added by the route, not by toInboxItem. */
  cardTitle?: string | null
  askedBy: string | null
  askedAt: string
  /** Pictures sent with the question, as links that work for an hour. Added by the route, not by toInboxItem. */
  pictures?: { url: string | null; caption: string | null; option?: string | null; current?: boolean }[]
}

export interface Answer {
  option: string | null
  reply: string | null
  /** What lands in unlock_note — readable on its own. */
  note: string
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string }
type AnswerResult = { ok: true; answer: Answer } | { ok: false; error: string }

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

export function buildQuestionInput(raw: {
  question: unknown
  options?: unknown
  context?: unknown
  projectId?: unknown
  stepId?: unknown
  useCase?: unknown
  useCases?: unknown
  reviewYes?: unknown
}): Result<{ question: string; input: QuestionJobInput }> {
  const question = str(raw.question)
  if (!question) return { ok: false, error: "question is required" }
  if (question.length > MAX_QUESTION_LEN) return { ok: false, error: `question is over ${MAX_QUESTION_LEN} characters` }

  const rawOptions = raw.options ?? []
  if (!Array.isArray(rawOptions) || rawOptions.some((o) => typeof o !== "string")) {
    return { ok: false, error: "options must be an array of strings" }
  }
  const seen = new Set<string>()
  const options: string[] = []
  for (const o of rawOptions as string[]) {
    const t = o.trim()
    if (!t || seen.has(t.toLowerCase())) continue
    if (t.length > MAX_OPTION_LEN) return { ok: false, error: `option "${t.slice(0, 20)}…" is over ${MAX_OPTION_LEN} characters` }
    seen.add(t.toLowerCase())
    options.push(t)
  }
  // One option is not a choice. Zero is fine: the owner answers in words.
  if (options.length === 1) return { ok: false, error: "give at least 2 options, or none for a free-text answer" }
  if (options.length > MAX_OPTIONS) return { ok: false, error: `at most ${MAX_OPTIONS} options — a phone screen holds about that many` }

  const context = str(raw.context)
  if (context && context.length > MAX_CONTEXT_LEN) return { ok: false, error: `context is over ${MAX_CONTEXT_LEN} characters` }

  const more = Array.isArray(raw.useCases) ? raw.useCases.filter((u): u is string => typeof u === "string" && !!u.trim()).map((u) => u.trim().slice(0, 120)) : []
  const useCase = str(raw.useCase)
  const extra = [...new Set(more)].filter((u) => u !== useCase).slice(0, 20)
  const reviewYes = str(raw.reviewYes)
  if (reviewYes) {
    if (!options.includes(reviewYes)) return { ok: false, error: "reviewYes must be one of the options, word for word" }
    if (!useCase && !extra.length) return { ok: false, error: "a review question names the use cases it asks about (useCase or useCases)" }
  }
  return {
    ok: true,
    value: {
      question,
      input: {
        kind: "question", options, context, projectId: str(raw.projectId), stepId: str(raw.stepId),
        ...(useCase ? { useCase } : {}), ...(extra.length ? { useCases: extra } : {}), ...(reviewYes ? { reviewYes } : {}),
      },
    },
  }
}

export function toInboxItem(row: Record<string, any>, projectNames: Record<string, string>): InboxItem {
  let input: Record<string, any> = {}
  try {
    input = typeof row.input === "string" ? JSON.parse(row.input) : (row.input ?? {})
  } catch {
    input = {}
  }
  const isQuestion = input?.kind === "question"
  const projectId = isQuestion ? str(input.projectId) : null
  return {
    id: String(row.id),
    kind: isQuestion ? "question" : "unlock",
    question: str(row.unlock_prompt) ?? str(row.title) ?? "(no prompt)",
    options: isQuestion && Array.isArray(input.options) ? input.options.filter((o: unknown): o is string => typeof o === "string") : [],
    context: isQuestion ? str(input.context) : null,
    projectId,
    projectName: projectId ? projectNames[projectId] ?? null : null,
    stepId: isQuestion ? str(input.stepId) : null,
    askedBy: str(row.assigned_to),
    askedAt: String(row.created_at),
  }
}

/**
 * Which card a question holds up: the one it was asked about, otherwise the blocked card that names this question as
 * what it waits on (raise_blocker with a questionId). Null when there is neither: the question stands on its own.
 */
export function cardOfQuestion(askedAbout: unknown, namedByBlocker: unknown): string | null {
  return str(askedAbout) ?? str(namedByBlocker)
}

export function resolveAnswer(item: InboxItem, body: { option?: unknown; reply?: unknown }): AnswerResult {
  const option = str(body.option)
  const reply = str(body.reply)
  if (!option && !reply) return { ok: false, error: "pick an option or write a reply" }
  // Exact match: the asking agent branches on the option string it offered.
  if (option && !item.options.includes(option)) return { ok: false, error: "that is not one of the options offered" }
  if (reply && reply.length > MAX_REPLY_LEN) return { ok: false, error: `reply is over ${MAX_REPLY_LEN} characters` }
  const note = option && reply ? `${option} — ${reply}` : (option ?? reply)!
  return { ok: true, answer: { option, reply, note } }
}

/** A question has nothing left to run once answered; a paused job resumes. */
export function statusAfterAnswer(kind: InboxKind): "completed" | "queued" {
  return kind === "question" ? "completed" : "queued"
}

/**
 * The use cases a question holds up: the one named when it was asked (useCase) and any named later with
 * question_about (useCases), without repeats. One question can hold up several (owner, 2026-11-25: a mail domain
 * waiting on him stops five FAR CNCPT use cases at once). Pure; checked in inbox.assert.ts.
 */
export function questionUseCases(input: unknown): string[] {
  const i = (input && typeof input === "object" ? input : {}) as { useCase?: unknown; useCases?: unknown }
  const all = [i.useCase, ...(Array.isArray(i.useCases) ? i.useCases : [])]
  return [...new Set(all.filter((u): u is string => typeof u === "string" && !!u.trim()).map((u) => u.trim()))]
}

/** The use cases an answer marks reviewed: every one the question names, only when it is a review question answered with its yes. */
export function reviewOnAnswer(input: unknown, option: string | null): string[] {
  const i = (input && typeof input === "object" ? input : {}) as { reviewYes?: unknown }
  if (typeof i.reviewYes !== "string" || !i.reviewYes || option !== i.reviewYes) return []
  return questionUseCases(input)
}

/** The list to store after naming more use cases on a question. */
export function addQuestionUseCases(input: unknown, more: string[]): string[] {
  const had = questionUseCases(input)
  return [...new Set([...had, ...more.map((u) => u.trim()).filter(Boolean)])]
}

/** What a waiting question offers and explains, for a list. Empty for a paused job, which has neither. */
export function questionParts(row: { input?: unknown }): { options?: string[]; context?: string; project_id?: string } {
  const item = toInboxItem({ id: "", ...row }, {})
  return {
    ...(item.options.length ? { options: item.options } : {}),
    ...(item.context ? { context: item.context } : {}),
    ...(item.projectId ? { project_id: item.projectId } : {}),
  }
}
