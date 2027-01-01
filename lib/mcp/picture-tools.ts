/**
 * Read-only tools a Claude page uses to show the planner's pictures live: the changes, the newest screenshots, and one
 * picture's data in the answer itself (a Claude page cannot load a picture from another address).
 * Rules: lib/gates/picture-source.ts. SQL and files: lib/gates/picture-store.ts. This file checks access.
 *
 * Wire-up: registerPictureTools(server) in registerPlannerTools.
 */
import { z } from "zod"
import type { ToolRegistry } from "@/lib/mcp/registry"
import { isUuid } from "@/lib/api/ids"
import { getMcpUserId, requireMcpScope, verifyMcpProjectAccess } from "@/lib/auth/mcp-context"
import { PICTURE_SOURCES, listLimit, pictureProblem, pictureWidth, type PictureSource } from "@/lib/gates/picture-source"
import { findPicture, readPicture, recentChanges, recentPictures } from "@/lib/gates/picture-store"

const text = (data: unknown) => ({ type: "text" as const, text: JSON.stringify(data) })
const ok = (data: unknown) => ({ content: [text(data)] })
const fail = (message: string) => ({ content: [text({ error: message })], isError: true })
const NOT_FOUND = "Picture not found or access denied"

/** Runs a tool: a missing scope is told as it is; anything else is logged and answered plainly. */
async function answer<T>(what: string, run: () => Promise<T>) {
  try { requireMcpScope("read") } catch (e) { return fail(e instanceof Error ? e.message : "Not allowed") }
  try { return await run() } catch (e) {
    console.error(`${what} failed`, e)
    return fail(`Could not ${what}`)
  }
}

/** The project to look in, or a refusal. None given means every project the person can open. */
async function projectProblem(projectId?: string): Promise<string | null> {
  if (!projectId) return null
  return isUuid(projectId) && (await verifyMcpProjectAccess(projectId)).hasAccess ? null : "Project not found or access denied"
}

export function registerPictureTools(server: ToolRegistry): void {
  server.tool(
    "gate_changes",
    "Changes shown before and after, newest first: title, why, project, where it was proved, date and the owner's verdict. Across every project, or one. Get each picture with gate_picture, source before or after and the change's id.",
    {
      projectId: z.string().optional().describe("Only this project. Leave out for every project"),
      waiting: z.boolean().optional().describe("True for only the changes the owner has not judged yet"),
      limit: z.number().optional().describe("1 to 100 (default 30)"),
    },
    async (a: { projectId?: string; waiting?: boolean; limit?: number }) => answer("list the changes", async () => {
      const problem = await projectProblem(a.projectId)
      if (problem) return fail(problem)
      const changes = await recentChanges({ userId: getMcpUserId(), projectId: a.projectId ?? null, waiting: a.waiting === true, limit: listLimit(a.limit) })
      return ok({ changes, count: changes.length })
    }),
  )

  server.tool(
    "gate_pictures",
    "The newest screenshots from page checks and flows, newest first, with the page or flow each belongs to. Across every project, or one. Get a picture with gate_picture, using the source and id given here.",
    { projectId: z.string().optional().describe("Only this project. Leave out for every project"), limit: z.number().optional().describe("1 to 100 (default 30)") },
    async (a: { projectId?: string; limit?: number }) => answer("list the pictures", async () => {
      const problem = await projectProblem(a.projectId)
      if (problem) return fail(problem)
      const pictures = await recentPictures({ userId: getMcpUserId(), projectId: a.projectId ?? null, limit: listLimit(a.limit) })
      return ok({ pictures, count: pictures.length })
    }),
  )

  server.tool(
    "gate_picture",
    "One picture, in the answer itself as an image, made smaller for the screen it is for. One picture per call.",
    {
      source: z.enum(PICTURE_SOURCES).describe("scan: a picture from page checks; frame: a flow's frame; before or after: a change's picture"),
      id: z.string().describe("The picture's id from gate_pictures, gate_status or flow_frames, or the change's id for before and after"),
      width: z.number().optional().describe("Widest it may be, 120 to 1600 (default 900, right for a phone). Never enlarged"),
    },
    async (a: { source: PictureSource; id: string; width?: number }) => answer("read the picture", async () => {
      const problem = pictureProblem(a.source, a.id)
      if (problem) return fail(problem)
      const found = await findPicture(a.source, a.id)
      if (!found || !(await verifyMcpProjectAccess(found.projectId)).hasAccess) return fail(NOT_FOUND)
      if (!found.key) return fail("This frame has no stored picture")
      const p = await readPicture(found.key, pictureWidth(a.width))
      return { content: [{ type: "image" as const, data: p.data, mimeType: p.mimeType }, text({ source: a.source, id: a.id, width: p.width, height: p.height })] }
    }),
  )
}
