/**
 * GET /api/now/picture?source=after&id=<id>&w=480: one stored picture, made no wider than asked, for the Now page.
 * Same access as the project it belongs to. A stored picture never changes, so the browser may keep it.
 */
import { type NextRequest, NextResponse } from "next/server"
import { getAuthContext, verifyProjectOwnership } from "@/lib/auth/auth-utils"
import { pictureProblem, pictureWidth, type PictureSource } from "@/lib/gates/picture-source"
import { findPicture, readPicture } from "@/lib/gates/picture-store"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  try {
    const auth = await getAuthContext()
    if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    const q = request.nextUrl.searchParams, source = q.get("source") ?? "", id = q.get("id") ?? ""
    const problem = pictureProblem(source, id)
    if (problem) return NextResponse.json({ error: problem }, { status: 400 })
    const found = await findPicture(source as PictureSource, id)
    if (!found?.key || !(await verifyProjectOwnership(found.projectId, auth.userId))) return NextResponse.json({ error: "Picture not found" }, { status: 404 })
    const p = await readPicture(found.key, pictureWidth(Number(q.get("w")) || undefined))
    return new NextResponse(new Uint8Array(Buffer.from(p.data, "base64")), {
      headers: { "Content-Type": p.mimeType, "Cache-Control": "private, max-age=604800, immutable", "X-Content-Type-Options": "nosniff" },
    })
  } catch (e) {
    console.error("[now] picture failed", e)
    return NextResponse.json({ error: "Could not load the picture" }, { status: 500 })
  }
}
