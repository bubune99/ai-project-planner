/**
 * GET /api/documents/:id/frames
 * A flow document's steps, each with the picture that stands for it (lib/flows/best-frames.ts). Picture links last an
 * hour. Same access as the project: its owner or someone it is shared with; everyone else gets a 404.
 */
import { type NextRequest, NextResponse } from "next/server"
import { sql } from "@/lib/db/client"
import { getAuthContext, verifyProjectOwnership } from "@/lib/auth/auth-utils"
import { isUuid } from "@/lib/api/ids"
import { bestFrames } from "@/lib/flows/best-frames"
import { parseFlowBlock } from "@/lib/flows/flow-model"

export const dynamic = "force-dynamic"

interface Row { id: string; step: string; kind: string; passed: boolean | null; blob_key: string | null; caption: string | null; env: string | null; captured_at: string }

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await getAuthContext()
    if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: "Not found" }, { status: 404 })
    const [doc] = (await sql`SELECT project_id, content FROM documents WHERE id = ${id} AND deleted_at IS NULL`) as { project_id: string | null; content: string | null }[]
    if (!doc?.project_id || !(await verifyProjectOwnership(doc.project_id, auth.userId))) return NextResponse.json({ error: "Not found" }, { status: 404 })
    let flow: ReturnType<typeof parseFlowBlock> = null
    try { flow = parseFlowBlock(doc.content ?? "") } catch { return NextResponse.json({ error: "The flow in this document could not be read" }, { status: 422 }) }
    if (!flow) return NextResponse.json({ steps: [] })
    const rows = (await sql`
      SELECT id, step, kind, passed, blob_key, caption, env, captured_at FROM flow_frames
      WHERE document_id = ${id} AND deleted_at IS NULL AND blob_key IS NOT NULL ORDER BY step, captured_at DESC
    `) as Row[]
    const best = bestFrames(rows)
    const { getSignedDownloadUrl, isR2Configured } = await import("@/lib/storage/r2-client")
    const signed = isR2Configured()
    const steps = await Promise.all(flow.steps.map(async (s) => {
      const f = best.get(s.id)
      return { id: s.id, title: s.title || s.screen, picture: f?.blob_key && signed ? { url: await getSignedDownloadUrl(f.blob_key, 3600), kind: f.kind, caption: f.caption, env: f.env, at: f.captured_at } : null }
    }))
    return NextResponse.json({ steps }, { headers: { "Cache-Control": "private, no-store" } })
  } catch (error) {
    console.error("flow pictures failed", error)
    return NextResponse.json({ error: "Could not load the flow's pictures" }, { status: 500 })
  }
}
