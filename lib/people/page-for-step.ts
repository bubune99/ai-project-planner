/**
 * Which scanned page shows what a step points at.
 *
 * A step names the page the way the code does ("/account/projects/[ref]"). A scan is saved under the address it was
 * taken at, which can be one real record ("/account/projects/cmx1vzexi000002nvrjw74dox"). Matched by name alone they
 * never met: on BYB (owner, 2027-01-01: "None of the changes or flows appear to have any screenshots") 28 steps said
 * "Not in the latest scan" while the pictures were stored.
 *
 * Pure. Checked by page-for-step.assert.ts.
 */

const PARAM = /^\[.+\]$/
const clean = (route: string) => route.split(/[?#]/)[0].replace(/\/+$/, "") || "/"

/** Parameters that take a name, where a record's address has no digit in it: /product/[slug] is /product/navy-tee. */
const NAMED = /^\[(\.\.\.)?\w*(slug|handle|name|tab|token|key)\]$/i

/** One record of `param`, not a page with its own name: "cmx1vz..." and "order-1116" are an [id]; "new" and "slips" are not. */
const isRecord = (param: string, seg: string) => PARAM.test(seg) || /\d/.test(seg) || (NAMED.test(param) && seg !== "new")

/** Is `scanned` the page `route` names, either by the same address or as one record of it? */
export function isPageOf(route: string, scanned: string): boolean {
  const a = clean(route), b = clean(scanned)
  if (a === b) return true
  const as = a.split("/"), bs = b.split("/")
  return as.length === bs.length && as.every((seg, i) => seg === bs[i] || (PARAM.test(seg) && isRecord(seg, bs[i])))
}

/** The scanned routes that show `route`: the same address first, then single records of it, in the order given. */
export function scannedRoutesOf(route: string, scanned: readonly string[]): string[] {
  const hits = scanned.filter((s) => isPageOf(route, s))
  return [...hits.filter((s) => clean(s) === clean(route)), ...hits.filter((s) => clean(s) !== clean(route))]
}

/** The first scanned page of `route` that `has` what the step points at, else the first one there is. */
export function pageForStep<T>(pages: Record<string, T | undefined>, route: string, has: (page: T) => boolean): { page: T; found: boolean } | null {
  const all = scannedRoutesOf(route, Object.keys(pages)).map((r) => pages[r]).filter((p): p is T => !!p)
  const hit = all.find(has)
  return hit ? { page: hit, found: true } : all.length ? { page: all[0], found: false } : null
}
