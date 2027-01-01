// npx -y tsx@4.23.15 lib/people/page-for-step.assert.ts
import assert from "node:assert/strict"
import { isPageOf, pageForStep, scannedRoutesOf } from "./page-for-step"

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log("ok  ", name) }

t("a page scanned at one record's address is the page the step names", () => {
  assert.ok(isPageOf("/account/projects/[ref]", "/account/projects/cmx1vzexi000002nvrjw74dox"))
  assert.ok(isPageOf("/admin/products/[id]/configure", "/admin/products/cmu8u3uzb015b3eizauwnv9qm/configure"))
  assert.ok(isPageOf("/account/projects/[ref]", "/account/projects/[id]"), "the name of the parameter does not matter")
  assert.ok(isPageOf("/a/[id]", "/a/x1?step=order"))
})

t("a record addressed by a name has no digit in it", () => {
  assert.ok(isPageOf("/product/[slug]", "/product/navy-quarter-zip"))
  assert.ok(!isPageOf("/product/[slug]", "/product/new"))
})

t("a page with its own name is not a record", () => {
  assert.ok(!isPageOf("/admin/orders/[id]", "/admin/orders/slips"))
  assert.ok(!isPageOf("/admin/orders/[id]", "/admin/orders/new"))
  assert.ok(!isPageOf("/admin/orders/[id]", "/admin/orders"))
  assert.ok(!isPageOf("/admin/orders/[id]", "/admin/orders/a1/production"))
  assert.ok(!isPageOf("/admin/orders/a1", "/admin/orders/a2"), "one record is not another")
})

t("the same address comes before single records", () => {
  assert.deepEqual(scannedRoutesOf("/o/[id]", ["/o/a1", "/o/[id]", "/x", "/o/b2"]), ["/o/[id]", "/o/a1", "/o/b2"])
})

t("the page that has the part is chosen over one that does not", () => {
  const pages = { "/o/a1": { has: false, k: "a" }, "/o/b2": { has: true, k: "b" } }
  assert.deepEqual(pageForStep(pages, "/o/[id]", (p) => p.has), { page: pages["/o/b2"], found: true })
  assert.deepEqual(pageForStep({ "/o/a1": pages["/o/a1"] }, "/o/[id]", (p) => p.has), { page: pages["/o/a1"], found: false })
  assert.equal(pageForStep(pages, "/other", (p) => p.has), null)
})

console.log(`\n${n} page-for-step checks passed`)
