/**
 * An inbox yes to a review question marks the use cases it names reviewed (card 7d414c29; owner, 2026-12-07, question
 * 3544f392: "Build card 7d414c29 so an inbox yes like mine marks them"). Called by the answer route, which only a
 * signed-in owner reaches, so the save is the owner's own act, the same as pressing Reviewed in the tab. The rule of
 * which answer counts is reviewOnAnswer (lib/inbox.ts, checked in lib/inbox.assert.ts).
 */
import { verifyProjectWriteAccess } from "@/lib/auth/auth-utils"
import { reviewOnAnswer } from "@/lib/inbox"
import { isReviewed, markReviewedFromInbox } from "./people-model"
import { loadFlows, saveFlows } from "./store"

/** The use cases marked reviewed by this answer (none when it is not a review question's yes). */
export async function markReviewedFromAnswer(input: unknown, option: string | null, userId: string, questionId: string, at: string): Promise<string[]> {
  const ids = reviewOnAnswer(input, option)
  const projectId = (input as { projectId?: unknown } | null)?.projectId
  if (!ids.length || typeof projectId !== "string" || !(await verifyProjectWriteAccess(projectId, userId))) return []
  const current = await loadFlows(projectId)
  // Only use cases still waiting: one he had already reviewed keeps how he reviewed it.
  const marked = ids.filter((id) => current.doc.flows.some((f) => f.id === id && !isReviewed(f)))
  if (!marked.length) return []
  const doc = marked.reduce((d, id) => markReviewedFromInbox(d, id, questionId, at), current.doc)
  await saveFlows({ projectId, userId, raw: doc, baseVersion: current.version, actor: "owner" })
  return marked
}
