/**
 * GET /api/now: what is being worked on and what just moved, across every project the signed-in person owns, with the
 * picture that carries each card. The last day; when nothing moved in it, the last week, and `week` says so.
 * Rules: lib/work/now-view.ts and moves.ts. Read only.
 */
import { getAuthContext } from "@/lib/auth/auth-utils"
import { ErrorCodes, errorResponse, successResponse } from "@/lib/api-utils"
import { foldMoves } from "@/lib/work/moves"
import { readActive, readMoves } from "@/lib/work/moves-store"
import { pausedIn, rowsOf, splitWorking, writtenOn } from "@/lib/work/now-view"
import { picturesFor } from "@/lib/work/now-pictures"

export const dynamic = "force-dynamic"
const DAY = 86_400_000

export async function GET() {
  try {
    const auth = await getAuthContext()
    if (!auth) return errorResponse(ErrorCodes.UNAUTHORIZED, "Sign in to see what is being worked on", 401)
    const now = new Date()
    const from = (days: number) => ({ userId: auth.userId, projectId: null, since: new Date(now.getTime() - days * DAY).toISOString() })
    const [moves, active] = await Promise.all([readMoves(from(1)), readActive(from(1))])
    let { moves: single, batches } = foldMoves(moves)
    let rows = rowsOf(single), week = false
    if (!rows.length) {
      ({ moves: single, batches } = foldMoves(await readMoves(from(7))))
      rows = rowsOf(single); week = true
    }
    const { live, quiet } = splitWorking(active, now), noted = writtenOn(active)
    const pictures = await picturesFor([...live, ...noted, ...rows.map((r) => ({ cardId: r.cardIds[r.cardIds.length - 1], projectId: r.projectId }))])
    return successResponse({ at: now.toISOString(), week, live, quiet, noted, rows, paused: pausedIn(single), tidied: batches.reduce((n, b) => n + b.count, 0), pictures })
  } catch (e) {
    console.error("[now] failed", e)
    return errorResponse(ErrorCodes.INTERNAL_ERROR, "Could not read what is being worked on")
  }
}
