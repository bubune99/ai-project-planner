/** Changes shown before and after: storing the two pictures and the copies to watch it with, listing, and the owner's judgment. Rules are in change-model.ts and copy-model.ts. */
import { gunzipSync, gzipSync } from "node:zlib"
import { sql } from "@/lib/db/client"
import { lessons, lessonsLine, parseChange, parseVerdict, type StoredChange } from "./change-model"
import { copiesKey, MAX_UNPACKED, parseFrames, type Frame } from "./copy-model"
import { GateError, imageType } from "./store"
import { notifyOwner } from "@/lib/notify/owner"

interface Row {
  id: string; title: string; why: string; route: string | null; check_key: string | null; stage: StoredChange["stage"]; build: string | null
  before_key: string; after_key: string; actor: "agent" | "owner"; created_at: string; verdict: "good" | "bad" | null; note: string | null; decided_at: string | null
}
const iso = (d: string | Date) => new Date(d).toISOString()

async function storage() {
  const r2 = await import("@/lib/storage/r2-client")
  if (!r2.isR2Configured()) throw new GateError("File storage is not configured on this server")
  return r2
}

/** One picture as it was sent, checked. */
function picture(base64: unknown, which: "before" | "after") {
  if (typeof base64 !== "string" || !base64) throw new GateError(`Send the ${which} picture`)
  const raw = Buffer.from(base64.replace(/^data:image\/\w+;base64,/, ""), "base64")
  if (raw.length > 2 * 1024 * 1024) throw new GateError(`The ${which} picture is over 2 MB`)
  const type = imageType(raw)
  if (!type) throw new GateError(`The ${which} picture must be WebP, JPEG or PNG`)
  return { raw, type, ext: type === "jpeg" ? "jpg" : type }
}

/** The copies sent with a change (gzipped JSON, base64). They are never worth losing a change over: a bad set is left out, with the reason. */
function copies(sent: unknown): { frames: Frame[]; error: string | null } {
  if (sent === undefined || sent === null || sent === "") return { frames: [], error: null }
  if (typeof sent !== "string") return { frames: [], error: "the copies must be gzipped JSON in base64" }
  try { return parseFrames(JSON.parse(gunzipSync(Buffer.from(sent, "base64"), { maxOutputLength: MAX_UNPACKED }).toString("utf8"))) }
  catch { return { frames: [], error: "the copies could not be read, or are too large" } }
}

/** Stores a change's files. With copies they share a folder, which is how the change is known to have them (copiesKey). */
async function storeFiles(projectId: string, raw: Record<string, unknown>, frames: Frame[]) {
  const before = picture(raw.beforeBase64, "before"), after = picture(raw.afterBase64, "after")
  const { uploadToR2 } = await storage()
  const at = (which: string, ext: string) => (frames.length ? `gates/${projectId}/changes/${folder}/${which}.${ext}` : `gates/${projectId}/changes/${crypto.randomUUID()}-${which}.${ext}`)
  const folder = crypto.randomUUID(), beforeKey = at("before", before.ext), afterKey = at("after", after.ext), key = frames.length ? copiesKey(beforeKey) : null
  await Promise.all([
    uploadToR2(beforeKey, before.raw, `image/${before.type}`), uploadToR2(afterKey, after.raw, `image/${after.type}`),
    ...(key ? [uploadToR2(key, gzipSync(JSON.stringify(frames)), "application/gzip")] : []),
  ])
  return { beforeKey, afterKey }
}

export async function createChange(a: { projectId: string; userId: string; actor: "agent" | "owner"; raw: Record<string, unknown> }) {
  const { change, errors } = parseChange(a.raw)
  if (errors.length) throw new GateError(errors.join(". "))
  const { frames, error } = copies(a.raw.copiesGz)
  const { beforeKey, afterKey } = await storeFiles(a.projectId, a.raw, frames)
  const [row] = (await sql`
    INSERT INTO gate_changes (project_id, title, why, route, check_key, stage, build, before_key, after_key, actor, created_by)
    VALUES (${a.projectId}, ${change.title}, ${change.why}, ${change.route ?? null}, ${change.checkKey ?? null}, ${change.stage}, ${change.build ?? null}, ${beforeKey}, ${afterKey}, ${a.actor}, ${a.userId})
    RETURNING id
  `) as { id: string }[]
  // An agent's change is for the owner to judge: tell their phone (when they turned that on).
  if (a.actor === "agent") await notifyOwner(a.userId, "change", { id: row.id, text: change.title, projectId: a.projectId })
  return { id: row.id, moments: frames.length, ...(error ? { copies: `Kept with pictures only: ${error}.` } : {}) }
}

/** The copies of one change, unpacked and read again through the rules. Null when it was kept with pictures only. */
export async function readCopies(projectId: string, id: string): Promise<Frame[] | null> {
  const [row] = (await sql`SELECT before_key FROM gate_changes WHERE id = ${id} AND project_id = ${projectId}`) as { before_key: string }[]
  const key = copiesKey(row?.before_key)
  if (!key) return null
  const { readFromR2 } = await storage()
  const packed = await readFromR2(key, MAX_UNPACKED)
  const { frames } = parseFrames(JSON.parse(gunzipSync(packed, { maxOutputLength: MAX_UNPACKED }).toString("utf8")))
  return frames.length ? frames : null
}

/** The project's changes, newest first, with short-lived links to their pictures, and what the owner's judgments add up to. */
export async function listChanges(projectId: string, withPictures = true) {
  const rows = (await sql`SELECT * FROM gate_changes WHERE project_id = ${projectId} ORDER BY created_at DESC LIMIT 100`) as Row[]
  const { getSignedDownloadUrl, isR2Configured } = await import("@/lib/storage/r2-client")
  const link = async (key: string) => (withPictures && isR2Configured() ? getSignedDownloadUrl(key, 3600) : null)
  const changes = await Promise.all(rows.map(async (r) => ({
    id: r.id, title: r.title, why: r.why, stage: r.stage, actor: r.actor, at: iso(r.created_at),
    ...(r.route ? { route: r.route } : {}), ...(r.check_key ? { checkKey: r.check_key } : {}), ...(r.build ? { build: r.build } : {}),
    ...(r.verdict ? { verdict: r.verdict, decidedAt: iso(r.decided_at ?? r.created_at) } : {}), ...(r.note ? { note: r.note } : {}),
    before: await link(r.before_key), after: await link(r.after_key), ...(copiesKey(r.before_key) ? { copies: true } : {}),
  })))
  const l = lessons(changes as StoredChange[])
  return { changes, lessons: l, line: lessonsLine(l) }
}

/** The owner says whether a change was good, in their own words. Saying it again replaces what they said before. */
export async function judgeChange(projectId: string, id: string, raw: unknown) {
  const { verdict, note, errors } = parseVerdict(raw)
  if (errors.length) throw new GateError(errors.join(". "))
  const rows = (await sql`
    UPDATE gate_changes SET verdict = ${verdict}, note = ${note || null}, decided_at = now() WHERE id = ${id} AND project_id = ${projectId} RETURNING id
  `) as { id: string }[]
  if (!rows.length) throw new GateError("Change not found")
  return { ok: true }
}
