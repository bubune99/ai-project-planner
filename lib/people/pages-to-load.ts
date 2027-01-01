/**
 * Which scanned pages People and flows loads: every page a step links to (so its steps can
 * show verified), the page being looked at, then others up to BROWSE_PAGES for the page
 * picker. Pure; checked by pages-to-load.assert.ts.
 */

import { scannedRoutesOf } from "./page-for-step"

/** A step that names a kind of page loads this many scanned records of it, not every one there is. */
export const RECORDS_PER_STEP = 5

export const BROWSE_PAGES = 8

interface PageRef { id: string; route: string }
interface DocLike { flows: ReadonlyArray<{ steps: ReadonlyArray<{ ref?: { route: string } | null }> }> }

export function pagesToLoad(pages: ReadonlyArray<PageRef> | undefined, doc: DocLike | undefined, current: string | null): string[] {
  if (!pages?.length) return []
  const byRoute = new Map(pages.map((p) => [p.route, p.id]))
  const routes = pages.map((p) => p.route)
  const out: string[] = []
  const add = (id: string | undefined) => { if (id && !out.includes(id)) out.push(id) }
  for (const f of doc?.flows ?? []) for (const s of f.steps) if (s.ref) for (const r of scannedRoutesOf(s.ref.route, routes).slice(0, RECORDS_PER_STEP)) add(byRoute.get(r))
  if (current) add(byRoute.get(current))
  const linked = out.length
  for (const p of pages) { if (out.length - linked >= BROWSE_PAGES) break; if (!out.includes(p.id)) add(p.id) }
  return out
}
