/**
 * GET /api/projects/[id]/gates/changes/[changeId]/copies
 *
 * The light copies a change is watched with: { frames } (lib/gates/copy-model.ts), cleaned when they were saved and
 * read through the same rules again here. 404 when the change was kept with pictures only.
 * Same access as the change's pictures: the project's owner or someone it is shared with.
 */
import { type NextRequest, NextResponse } from "next/server"
import { getAuthContext, verifyProjectOwnership } from "@/lib/auth/auth-utils"
import { ownError } from "@/lib/api/error-text"
import { isUuid } from "@/lib/api/ids"
import { readCopies } from "@/lib/gates/change-store"
import { GateError } from "@/lib/gates/store"

export const dynamic = "force-dynamic"
type Ctx = { params: Promise<{ id: string; changeId: string }> }

export async function GET(_request: NextRequest, { params }: Ctx) {
  try {
    const auth = await getAuthContext()
    if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const { id: projectId, changeId } = await params
    if (!isUuid(projectId) || !isUuid(changeId)) return NextResponse.json({ error: "Change not found" }, { status: 404 })
    if (!(await verifyProjectOwnership(projectId, auth.userId))) return NextResponse.json({ error: "Project not found" }, { status: 404 })
    const frames = await readCopies(projectId, changeId)
    if (!frames) return NextResponse.json({ error: "This change was kept with pictures only" }, { status: 404 })
    return NextResponse.json({ frames }, { headers: { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" } })
  } catch (error) {
    const ours = ownError(error, GateError)
    if (ours) return NextResponse.json({ error: ours.message }, { status: 503 })
    console.error("change copies failed", error)
    return NextResponse.json({ error: "Could not load the copies" }, { status: 500 })
  }
}
