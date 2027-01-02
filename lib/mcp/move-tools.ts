/**
 * card_moves: what is being worked on and what just moved, in one read (card b3488286). One call instead of one per
 * card, because every connector read counts toward the same limit per minute.
 * Rules: lib/work/moves.ts. SQL: lib/work/moves-store.ts.
 *
 * Wire-up: registerMoveTools(server) in registerPlannerTools.
 */
import { z } from "zod"
import type { ToolRegistry } from "@/lib/mcp/registry"
import { isUuid } from "@/lib/api/ids"
import { getMcpUserId, requireMcpScope, verifyMcpProjectAccess } from "@/lib/auth/mcp-context"
import { foldMoves, sinceTime } from "@/lib/work/moves"
import { readActive, readMoves } from "@/lib/work/moves-store"

const text = (data: unknown) => ({ type: "text" as const, text: JSON.stringify(data) })
const ok = (data: unknown) => ({ content: [text(data)] })
const fail = (message: string) => ({ content: [text({ error: message })], isError: true })

const DEFAULT_MOVES = 50
const MOST_MOVES = 200

export function registerMoveTools(server: ToolRegistry): void {
  server.tool(
    "card_moves",
    "What is being worked on and what just moved, across every project or one. working: cards in progress with who holds them and the newest note. noted: cards somebody wrote on since then that are in another column. moves: each card's column before and after and who moved it (by), newest first. batches: many cards given the same move seconds apart, one line each.",
    {
      projectId: z.string().optional().describe("Only this project. Leave out for every project"),
      since: z.string().optional().describe("ISO time to start from (default: the last 24 hours; at most 14 days)"),
      limit: z.number().optional().describe("Most moves, and most noted cards, to return: 1 to 200 (default 50). Cards in progress always all come"),
    },
    async (a: { projectId?: string; since?: string; limit?: number }) => {
      try { requireMcpScope("read") } catch (e) { return fail(e instanceof Error ? e.message : "Not allowed") }
      try {
        if (a.projectId && !(isUuid(a.projectId) && (await verifyMcpProjectAccess(a.projectId)).hasAccess)) return fail("Project not found or access denied")
        const since = sinceTime(a.since, new Date())
        if (!since) return fail("since must be a time, for example 2027-01-02T09:00:00Z")
        const where = { userId: getMcpUserId(), projectId: a.projectId ?? null, since }
        const [all, active] = await Promise.all([readMoves(where), readActive(where)])
        const { moves, batches } = foldMoves(all)
        const limit = Math.min(Math.max(Math.trunc(a.limit ?? DEFAULT_MOVES) || DEFAULT_MOVES, 1), MOST_MOVES)
        const noted = active.filter((c) => c.column !== "in-progress")
        return ok({
          since,
          working: active.filter((c) => c.column === "in-progress"),
          noted: noted.slice(0, limit), notedInAll: noted.length,
          moves: moves.slice(0, limit), movesInAll: moves.length, batches,
        })
      } catch (e) {
        console.error("card_moves failed", e)
        return fail("Could not read what moved")
      }
    },
  )
}
