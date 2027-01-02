/**
 * Checks: reading and writing page checklists, verdicts and pictures.
 * Every rule (what counts as cleared, what comes next, which pictures to
 * delete) is in gate-model.ts; this file is SQL and file storage only.
 * Callers check access first: these functions trust the ids they are given.
 */
import { sql } from "@/lib/db/client"
import { checkMarker, failedCheckCard } from "@/lib/intake/check-card"
import { closeFixCards, upsertFixCard } from "@/lib/intake/check-card-store"
import {
  alignToPrevious, allChecks, everyCheck, auditLog, checkKey, mergePartial, splitFindings, checkState, diffChecklists, sameCriteria, scanFindings, scorecard, standingKeys,
  hookLine, imagesToExpire, nextCheck, summarize, validateChecklist,
  type Actor, type Checklist, type Region, type Result, type StoredImage, type Verdict,
} from "./gate-model"

export interface ChecklistRow {
  id: string
  project_id: string
  route: string
  version: number
  title: string | null
  env: string | null
  build: string | null
  doc: Checklist
  created_at: string
}

export class GateError extends Error {}

const iso = (d: string | Date) => new Date(d).toISOString()

async function resultsOf(checklistId: string): Promise<Result[]> {
  const rows = (await sql`
    SELECT check_key, actor, status, note, created_at FROM gate_results WHERE checklist_id = ${checklistId} ORDER BY created_at
  `) as { check_key: string; actor: Actor; status: Verdict; note: string | null; created_at: string }[]
  return rows.map((r) => ({ key: r.check_key, actor: r.actor, status: r.status, note: r.note ?? undefined, at: iso(r.created_at) }))
}

export async function getChecklist(checklistId: string): Promise<ChecklistRow | null> {
  const [row] = (await sql`
    SELECT id, project_id, route, version, title, env, build, doc, created_at FROM gate_checklists WHERE id = ${checklistId}
  `) as ChecklistRow[]
  return row ?? null
}

async function latestFor(projectId: string, route: string, before?: number): Promise<ChecklistRow | null> {
  const [row] = (await sql`
    SELECT id, project_id, route, version, title, env, build, doc, created_at FROM gate_checklists
    WHERE project_id = ${projectId} AND route = ${route} AND (${before ?? null}::int IS NULL OR version < ${before ?? null}::int)
    ORDER BY version DESC LIMIT 1
  `) as ChecklistRow[]
  return row ?? null
}

/** Where a page stands: its checks, and how it compares with its plan. The agent may finish only when both are clear. */
async function progress(row: ChecklistRow, results: Result[]) {
  const { planStatus } = await import("./plan-store")
  const summary = summarize(row.doc, results), plan = await planStatus(row.project_id, row.doc)
  const hook = summary.done && !plan.clear
    ? `All ${summary.total} checks on ${row.route} are cleared, but you may not finish yet. ${plan.line}`
    : [hookLine(row.doc, results), plan.line].filter(Boolean).join(" ")
  return { summary, next: nextCheck(row.doc, results), hook, plan, mayFinish: summary.done && plan.clear }
}

/**
 * Saves a scan of a page. What is already known is kept: a control found again keeps its number, the criteria someone
 * wrote for it and the verdicts given on it. When nothing about what is asked has changed, the checklist stays the
 * same version and only where things sit and what the scan found are refreshed. Otherwise a new version starts, and
 * verdicts carry over for every control whose criteria are unchanged, so only what is new or changed is worked again.
 */
export async function saveChecklist(a: { projectId: string; userId: string; list: Checklist; env?: string; build?: string; region?: Region }) {
  const prev = await latestFor(a.projectId, a.list.route)
  // A targeted scan covers one part of the page: it is put back into the whole list before anything else.
  const partial = a.region && prev ? mergePartial(prev.doc, a.list, a.region) : null
  const list = alignToPrevious(prev?.doc ?? null, partial ? partial.list : a.list)
  const issues = validateChecklist(list)
  if (issues.length) throw new GateError(issues.slice(0, 8).map((i) => `${i.where}: ${i.message}`).join("; "))
  let row: ChecklistRow, created = false, carried = 0
  if (prev && sameCriteria(prev.doc, list)) {
    await sql`UPDATE gate_checklists SET doc = ${JSON.stringify(list)}::jsonb, env = COALESCE(${a.env ?? null}, env), build = COALESCE(${a.build ?? null}, build) WHERE id = ${prev.id}`
    row = { ...prev, doc: list }
  } else {
    ;[row] = (await sql`
      INSERT INTO gate_checklists (project_id, route, version, title, env, build, doc, created_by)
      VALUES (${a.projectId}, ${list.route}, ${(prev?.version ?? 0) + 1}, ${list.title ?? null}, ${a.env ?? null}, ${a.build ?? null}, ${JSON.stringify(list)}::jsonb, ${a.userId})
      RETURNING id, project_id, route, version, title, env, build, doc, created_at
    `) as ChecklistRow[]
    created = true
    if (prev) {
      const keys = standingKeys(prev.doc, list)
      if (keys.length) {
        const moved = (await sql`
          INSERT INTO gate_results (checklist_id, check_key, actor, status, note, created_by, created_at)
          SELECT ${row.id}, check_key, actor, status, note, created_by, created_at FROM gate_results
          WHERE checklist_id = ${prev.id} AND check_key = ANY(${keys}::text[]) RETURNING 1
        `) as unknown[]
        carried = moved.length
      }
    }
  }
  // After a targeted scan, checks in that area that had been cleared are put back in question: the area was changed,
  // so what was true of it before has to be looked at again.
  let reopened = 0
  if (partial && partial.touched.length) {
    const now = await resultsOf(row.id), again = everyCheck(list).filter((c) => partial.touched.includes(c.n) && ["passed", "waived"].includes(checkState(now, c.key)))
    if (again.length) {
      await sql`
        INSERT INTO gate_results (checklist_id, check_key, actor, status, note, created_by)
        SELECT ${row.id}, k, 'scan', 'failed', 'This area was changed and scanned again: verify it again.', ${a.userId} FROM unnest(${again.map((c) => c.key)}::text[]) AS k
      `
      reopened = again.length
    }
  }
  // What the scan found is recorded as claims: flagged, waiting for a reviewer to look at the real thing. A claim the
  // record already holds for that check (the same finding, whatever the exact measurements) is not raised again, so a
  // claim that was confirmed or dismissed stays decided.
  const same = (note: string) => note.replace(/[\d.]+/g, "#")
  const known = await resultsOf(row.id)
  const fresh = scanFindings(list).filter((f) => { const last = known.filter((r) => r.key === f.key && r.actor === "scan").at(-1); return !last || same(last.note ?? "") !== same(f.note) })
  if (fresh.length) {
    await sql`
      INSERT INTO gate_results (checklist_id, check_key, actor, status, note, created_by)
      SELECT ${row.id}, t.k, 'scan', 'failed', t.n, ${a.userId} FROM unnest(${fresh.map((f) => f.key)}::text[], ${fresh.map((f) => f.note)}::text[]) AS t(k, n)
    `
  }
  return {
    checklistId: row.id, version: row.version, created, carried, findings: fresh.length, reopened, checklist: list,
    changes: created ? diffChecklists(prev?.doc ?? null, list) : { added: [], removed: [], kept: allControls(list) },
    ...(await progress(row, await resultsOf(row.id))),
  }
}

const allControls = (l: Checklist) => l.views.reduce((t, v) => t + v.controls.length, 0)

/** Records one verdict on each of the given checks. */
export async function recordResults(a: { checklist: ChecklistRow; userId: string; keys: string[]; actor: Actor; status: Verdict; note?: string }) {
  if (a.status === "waived" && a.actor !== "owner") throw new GateError("Only the owner can waive a check")
  const known = new Set(everyCheck(a.checklist.doc).map((c) => c.key))
  const unknown = a.keys.filter((k) => !known.has(k))
  if (!a.keys.length) throw new GateError("Pass at least one check key")
  if (unknown.length) throw new GateError(`Not on this checklist: ${unknown.slice(0, 5).join(", ")}`)
  if (a.status === "failed" && !a.note?.trim()) throw new GateError("A failed check needs a note saying what went wrong")
  // Dismissing something the scan flagged takes a reason: what was looked at and why it is not a problem.
  if (a.actor === "reviewer" && a.status === "passed" && (a.note?.trim().length ?? 0) < 12) {
    const now = await resultsOf(a.checklist.id)
    if (a.keys.some((k) => checkState(now, k) === "flagged")) throw new GateError("Dismissing a flag needs a note: what you looked at and why it is not a problem")
  }
  await sql`
    INSERT INTO gate_results (checklist_id, check_key, actor, status, note, created_by)
    SELECT ${a.checklist.id}, k, ${a.actor}, ${a.status}, ${a.note ?? null}, ${a.userId} FROM unnest(${a.keys}::text[]) AS k
  `
  // A failed check is a bug: it goes straight to Up next as a card; a pass closes that card (owner, 2026-11-16).
  // The verdict is already recorded; a failure here is logged, never lost or thrown at the caller.
  try {
    const c = a.checklist
    if (a.status === "failed") {
      for (const key of a.keys) await upsertFixCard(c.project_id, failedCheckCard({ checklistId: c.id, route: c.route, key, note: a.note ?? "", actor: a.actor, build: c.build }))
    } else if (a.status === "passed") {
      await closeFixCards(c.project_id, a.keys.map((k) => checkMarker(c.id, k)))
    }
  } catch (e) {
    console.error("[gates] check recorded but its fix card was not made or closed", a.checklist.id, e instanceof Error ? e.message : e)
  }
  return progress(a.checklist, await resultsOf(a.checklist.id))
}

/**
 * Takes the owner's own verdict on these checks back (Checks check, 2026-11-15: a verdict could not be returned to
 * "not checked" from the page). Only the owner's rows go; what the agents recorded stays, so the check shows again
 * whatever the work itself says. Callers have checked this is the owner.
 */
export async function clearOwnerVerdict(a: { checklist: ChecklistRow; keys: string[] }) {
  if (!a.keys.length) throw new GateError("Pass at least one check key")
  await sql`DELETE FROM gate_results WHERE checklist_id = ${a.checklist.id} AND actor = 'owner' AND check_key = ANY(${a.keys}::text[])`
  return progress(a.checklist, await resultsOf(a.checklist.id))
}

export function imageType(raw: Buffer): "webp" | "jpeg" | "png" | null {
  if (raw.subarray(0, 4).toString("ascii") === "RIFF" && raw.subarray(8, 12).toString("ascii") === "WEBP") return "webp"
  if (raw[0] === 0xff && raw[1] === 0xd8) return "jpeg"
  if (raw.subarray(1, 4).toString("ascii") === "PNG") return "png"
  return null
}

/** Stores a view's picture, or a picture proving a check, then deletes whatever the retention rule no longer keeps. */
export async function attachImage(a: { checklist: ChecklistRow; userId: string; kind: "view" | "evidence"; refKey: string; imageBase64: string }) {
  const doc = a.checklist.doc
  // A view's picture may be one of several screenshots: "<view key>@<shot id>".
  const [viewKey, shotId] = a.refKey.split("@")
  const view = doc.views.find((v) => v.key === viewKey)
  if (a.kind === "view" && (!view || (shotId !== undefined && !(view.shots ?? []).some((s) => s.id === shotId)))) throw new GateError(`No view "${a.refKey}" on this checklist`)
  if (a.kind === "evidence" && !everyCheck(doc).some((c) => c.key === a.refKey)) throw new GateError(`No check "${a.refKey}" on this checklist`)
  const raw = Buffer.from(a.imageBase64.replace(/^data:image\/\w+;base64,/, ""), "base64")
  if (raw.length > 4 * 1024 * 1024) throw new GateError("Image is over 4 MB")
  const type = imageType(raw)
  if (!type) throw new GateError("Image must be WebP, JPEG or PNG")
  const { uploadToR2, isR2Configured } = await import("@/lib/storage/r2-client")
  if (!isR2Configured()) throw new GateError("File storage is not configured on this server")
  const blobKey = `gates/${a.checklist.project_id}/${a.checklist.id}/${crypto.randomUUID()}.${type === "jpeg" ? "jpg" : type}`
  await uploadToR2(blobKey, raw, `image/${type}`)
  const [row] = (await sql`
    INSERT INTO gate_images (project_id, checklist_id, kind, ref_key, blob_key, byte_size, created_by)
    VALUES (${a.checklist.project_id}, ${a.checklist.id}, ${a.kind}, ${a.refKey}, ${blobKey}, ${raw.length}, ${a.userId})
    RETURNING id
  `) as { id: string }[]
  let swept = null
  try { swept = await sweepGateImages(new Date(), a.checklist.project_id, a.checklist.route) } catch { /* cleanup is best-effort; the picture is saved */ }
  return { imageId: row.id, byteSize: raw.length, swept }
}

/** Stores a view's extract: the page's own HTML with its styles written inline, gzipped. The planner draws it instead of a picture. */
export async function attachExtract(a: { checklist: ChecklistRow; userId: string; viewKey: string; gzBase64: string }) {
  if (!a.checklist.doc.views.some((v) => v.key === a.viewKey)) throw new GateError(`No view "${a.viewKey}" on this checklist`)
  const raw = Buffer.from(a.gzBase64, "base64")
  if (raw[0] !== 0x1f || raw[1] !== 0x8b) throw new GateError("The extract must be gzipped")
  if (raw.length > 1.5 * 1024 * 1024) throw new GateError("The extract is over 1.5 MB gzipped")
  const { uploadToR2, isR2Configured } = await import("@/lib/storage/r2-client")
  if (!isR2Configured()) throw new GateError("File storage is not configured on this server")
  const blobKey = `gates/${a.checklist.project_id}/${a.checklist.id}/${crypto.randomUUID()}.html.gz`
  await uploadToR2(blobKey, raw, "application/gzip")
  const [row] = (await sql`
    INSERT INTO gate_images (project_id, checklist_id, kind, ref_key, blob_key, byte_size, created_by)
    VALUES (${a.checklist.project_id}, ${a.checklist.id}, 'extract', ${a.viewKey}, ${blobKey}, ${raw.length}, ${a.userId})
    RETURNING id
  `) as { id: string }[]
  try { await sweepGateImages(new Date(), a.checklist.project_id, a.checklist.route) } catch { /* cleanup is best-effort */ }
  return { extractId: row.id, byteSize: raw.length }
}

/** A view's extract as HTML text, with anything that could run removed. Null when none is stored. */
export async function readExtract(checklistId: string, viewKey: string): Promise<string | null> {
  const [row] = (await sql`
    SELECT blob_key FROM gate_images WHERE checklist_id = ${checklistId} AND kind = 'extract' AND ref_key = ${viewKey} AND deleted_at IS NULL
    ORDER BY captured_at DESC LIMIT 1
  `) as { blob_key: string }[]
  if (!row) return null
  const { getSignedDownloadUrl } = await import("@/lib/storage/r2-client")
  const res = await fetch(await getSignedDownloadUrl(row.blob_key, 60))
  if (!res.ok) return null
  const { gunzipSync } = await import("node:zlib")
  const html = gunzipSync(Buffer.from(await res.arrayBuffer()), { maxOutputLength: 12 * 1024 * 1024 }).toString("utf8")
  // The page shows this in a sealed frame where nothing can run; scripts and handlers are removed as well.
  return html.replace(/<script[\s\S]*?<\/script\s*>/gi, "").replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, "").replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "$1=$2#$2")
}

/** Applies the retention rule to one page's pictures (all versions), or to a whole project. */
export async function sweepGateImages(now: Date, projectId: string, route?: string) {
  const rows = (await sql`
    SELECT i.id, i.kind, i.ref_key, i.blob_key, i.byte_size, i.captured_at, c.id AS checklist_id, c.route, c.version
    FROM gate_images i JOIN gate_checklists c ON c.id = i.checklist_id
    WHERE i.deleted_at IS NULL AND i.project_id = ${projectId} AND (${route ?? null}::text IS NULL OR c.route = ${route ?? null})
  `) as { id: string; kind: StoredImage["kind"]; ref_key: string; blob_key: string; captured_at: string; checklist_id: string; route: string; version: number }[]
  const byRoute = new Map<string, typeof rows>()
  for (const r of rows) byRoute.set(r.route, [...(byRoute.get(r.route) ?? []), r])
  const expire: typeof rows = []
  for (const list of byRoute.values()) {
    const current = Math.max(...list.map((r) => r.version))
    const currentId = list.find((r) => r.version === current)!.checklist_id
    const results = await resultsOf(currentId)
    const images: StoredImage[] = list.map((r) => ({ id: r.id, kind: r.kind, version: r.version, key: r.ref_key, capturedAt: iso(r.captured_at) }))
    // The screenshots the current version still shows are kept, whatever version took them (see imagesToExpire).
    const shown = await shownKeys(currentId)
    const ids = new Set(imagesToExpire(images, current, (key) => checkState(results, key), now, undefined, (key) => shown.has(key)))
    expire.push(...list.filter((r) => ids.has(r.id)))
  }
  if (!expire.length) return { checked: rows.length, expired: 0, bytesFreed: 0 }
  const { deleteMultipleFromR2 } = await import("@/lib/storage/r2-client")
  const keys = expire.map((r) => r.blob_key)
  for (let i = 0; i < keys.length; i += 500) await deleteMultipleFromR2(keys.slice(i, i + 500))
  const [freed] = (await sql`
    WITH gone AS (UPDATE gate_images SET deleted_at = now() WHERE id = ANY(${expire.map((r) => r.id)}::uuid[]) RETURNING byte_size)
    SELECT COALESCE(SUM(byte_size), 0)::int AS bytes FROM gone
  `) as { bytes: number }[]
  return { checked: rows.length, expired: expire.length, bytesFreed: freed.bytes }
}

/** The view@shot keys a checklist version shows: what its pictures are looked up by. */
async function shownKeys(checklistId: string): Promise<Set<string>> {
  const [row] = (await sql`SELECT doc FROM gate_checklists WHERE id = ${checklistId}`) as { doc: Checklist }[]
  return new Set((row?.doc?.views ?? []).flatMap((v) => (v.shots ?? []).map((s) => `${v.key}@${s.id}`)))
}

/** Every page of a project that has a checklist: its latest version and where it stands. */
/** The latest checklist of every page in a project, without its verdicts. */
export async function latestChecklists(projectId: string): Promise<ChecklistRow[]> {
  return (await sql`
    SELECT DISTINCT ON (route) id, project_id, route, version, title, env, build, doc, created_at
    FROM gate_checklists WHERE project_id = ${projectId} ORDER BY route, version DESC
  `) as ChecklistRow[]
}

export async function listPages(projectId: string) {
  const rows = (await sql`
    SELECT DISTINCT ON (route) id, project_id, route, version, title, env, build, doc, created_at
    FROM gate_checklists WHERE project_id = ${projectId} ORDER BY route, version DESC
  `) as ChecklistRow[]
  return Promise.all(rows.map(async (row) => {
    const p = await progress(row, await resultsOf(row.id))
    return { id: row.id, route: row.route, title: row.title, version: row.version, env: row.env, build: row.build, createdAt: iso(row.created_at), controls: allControls(row.doc), views: row.doc.views.length, summary: p.summary, mayFinish: p.mayFinish }
  }))
}

/** One page's checklist with its verdicts, its pictures (short-lived links) and what changed since the version before. */
export async function loadPage(row: ChecklistRow) {
  const results = await resultsOf(row.id)
  // This version's pictures, and for the screenshots it carried forward from an earlier scan of the same page, the
  // picture that scan took. Found 2026-11-16: a close-up rescan kept page@s0 in its list, but the picture stayed with
  // the version before, so use case steps on that page showed no screenshot.
  const shown = Array.from(new Set(row.doc.views.flatMap((v) => (v.shots ?? []).map((s) => `${v.key}@${s.id}`))))
  const images = (await sql`
    SELECT DISTINCT ON (i.kind, i.ref_key) i.id, i.kind, i.ref_key, i.blob_key, i.captured_at FROM gate_images i
    JOIN gate_checklists c ON c.id = i.checklist_id
    WHERE i.deleted_at IS NULL AND c.project_id = ${row.project_id} AND c.route = ${row.route} AND c.version <= ${row.version}
      AND (i.checklist_id = ${row.id} OR (i.kind = 'view' AND i.ref_key = ANY(${shown}::text[])))
    ORDER BY i.kind, i.ref_key, c.version DESC, i.captured_at DESC
  `) as { id: string; kind: StoredImage["kind"]; ref_key: string; blob_key: string; captured_at: string }[]
  const { getSignedDownloadUrl, isR2Configured } = await import("@/lib/storage/r2-client")
  const extracts = images.filter((i) => i.kind === "extract").map((i) => i.ref_key)
  const signed = isR2Configured()
    ? await Promise.all(images.filter((i) => i.kind !== "extract").map(async (i) => ({ id: i.id, kind: i.kind, key: i.ref_key, url: await getSignedDownloadUrl(i.blob_key, 3600), capturedAt: iso(i.captured_at) })))
    : []
  const prev = await latestFor(row.project_id, row.route, row.version)
  return {
    id: row.id, route: row.route, title: row.title, version: row.version, env: row.env, build: row.build, createdAt: iso(row.created_at),
    // What the scan flagged and nobody has validated yet, with what it claimed: the validator's work list.
    flagged: allChecks(row.doc, results).filter((c) => checkState(results, c.key) === "flagged").map((c) => ({ key: c.key, n: c.n, label: c.label, view: c.view, claim: results.filter((r) => r.key === c.key && r.actor === "scan").at(-1)?.note ?? "" })),
    // Who deals with what. Errors are found, confirmed and fixed by agents and are never the owner's question.
    // Matters of taste (it works, but may not look the way they like) are the owner's to judge.
    ...(() => {
      const open = (n: number, c: { workflows: { name: string }[]; states: string[] }) => { const st = checkState(results, checkKey(n, c.workflows[0].name, c.states[0])); return st === "flagged" || st === "failed" }
      const all = row.doc.views.flatMap((v) => v.controls.filter((c) => c.issues?.length && open(c.n, c)).map((c) => ({ n: c.n, label: c.label, view: v.key, key: checkKey(c.n, c.workflows[0].name, c.states[0]), ...splitFindings(c.issues) })))
      return { yours: all.filter((c) => !c.errors.length && c.taste.length).map((c) => ({ n: c.n, label: c.label, key: c.key, taste: c.taste })), handled: all.filter((c) => c.errors.length).length }
    })(),
    // Every verdict in order (the newest 200), and what the record says about how well the arrangement is working.
    log: auditLog(row.doc, results).slice(-200).reverse(), score: scorecard(row.doc, results),
    checklist: row.doc, results, images: signed, extracts, changes: diffChecklists(prev?.doc ?? null, row.doc), ...(await progress(row, results)),
  }
}
