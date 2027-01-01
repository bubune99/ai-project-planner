"use client"

/*
 * People and flows tab: who the project is for, what they come to do, and
 * whether each step of that has been proved to work. Any text can be changed
 * in place; every change is saved and recorded. Display only: states, scores,
 * the meaning of a comparison row and the record's wording come from lib/people.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  MAX_WAYS, OWNER, STEP_WORD, areaMeaning, cellKind, everyStep, findControl, freshId, isReviewed, markReviewed, orphans, proposedByOf, refOf, sameRef, scoreFlow, shiftSpans, stepState, waitingForReview,
  type ControlRef, type FlowDoc, type PageRecord, type Person, type Step, type StepState,
} from "@/lib/people/people-model"
import { pageForStep } from "@/lib/people/page-for-step"
import { shotAt, type Checklist, type Result, type View } from "@/lib/gates/gate-model"
import { KIND_WORD, LENS, SHIP_FLOOR, handledBy, lensLaws, lowScores, type Coverage, type StoredWalk } from "@/lib/walks/walk-model"
import { pagesToLoad } from "@/lib/people/pages-to-load"
import { Shots, type Piece } from "./ChecksTab"
import { stableUrls, type Kept } from "@/lib/gates/stable-urls"
import { UseCaseFlow } from "./UseCaseFlow"
import { pathsOf } from "@/lib/people/branches"
import { Failed, Loading, Seg, ago, fmtDate, useJson } from "./shared"
import { PeopleGaps } from "./PeopleGaps"
import type { FlowCover } from "@/lib/walks/step-coverage"

interface LogEntry { version: number; actor: "owner" | "agent"; lines: string[]; at: string }
interface FlowsData { doc: FlowDoc; version: number; log: LogEntry[]; pages: { id: string; route: string; title: string | null }[]; canEdit: boolean }
interface PageData {
  id: string; route: string; checklist: Checklist; results: Result[]; images: { kind: "view" | "evidence"; key: string; url: string }[]
}

interface FreshPage { route: string; state: "current" | "behind" | "unknown"; line: string }
interface FreshData { line: string; behind: number; pages: FreshPage[] }

/** Where each page's stored picture stands against what has shipped since (lib/gates/fresh-model.ts). */
function useFresh(projectId: string) {
  const [fresh, setFresh] = useState<FreshData | null>(null)
  useEffect(() => {
    let off = false
    fetch(`/api/projects/${projectId}/gates/ships`).then((r) => (r.ok ? r.json() : null)).then((j) => { if (!off && j) setFresh(j) }).catch(() => undefined)
    return () => { off = true }
  }, [projectId])
  return fresh
}

/** Every scanned page of the project, by route: its checklist, its verdicts and its screenshots. */
function usePages(projectId: string, pages: FlowsData["pages"] | undefined, doc: FlowDoc | undefined, route: string | null) {
  const [byRoute, setByRoute] = useState<Record<string, PageData>>({})
  const kept = useRef<Record<string, Kept>>({})
  // Every page a step links to, else its steps read "nothing behind them" (lib/people/pages-to-load).
  const ids = pagesToLoad(pages, doc, route).join(",")
  useEffect(() => {
    if (!ids) return
    let off = false
    const load = () => Promise.all(ids.split(",").map((id) => fetch(`/api/projects/${projectId}/gates/${id}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)))
      .then((all) => {
        if (off) return
        // Keep each picture's first address while it is the same picture, so a refresh does not make them blink.
        setByRoute(Object.fromEntries(all.filter(Boolean).map((p: PageData) => {
          const s = stableUrls(p.images, kept.current[p.id] ?? {}, Date.now())
          kept.current[p.id] = s.kept
          return [p.route, { ...p, images: s.images }]
        })))
      })
    load()
    // Steps turn verified while agents work: refresh while the tab is in view.
    const t = setInterval(() => { if (document.visibilityState === "visible") load() }, 60000)
    return () => { off = true; clearInterval(t) }
  }, [projectId, ids])
  return byRoute
}

/** Text that can be changed where it stands. Leaving the field (or Enter) keeps what was typed. */
function Ed({ value, onSave, label, as: Tag = "span", hint, required, can }: { value: string; onSave: (v: string) => void; label: string; as?: "span" | "div" | "b" | "h3"; hint?: string; required?: boolean; can: boolean }) {
  if (!can) return <Tag className="opx-pf-ed off">{value || hint}</Tag>
  return (
    <Tag
      key={value} className="opx-pf-ed" role="textbox" aria-label={label} tabIndex={0} data-hint={hint ?? "Not known yet"}
      contentEditable="plaintext-only" suppressContentEditableWarning spellCheck={false}
      onBlur={(e) => { const v = e.currentTarget.innerText.replace(/\s+/g, " ").trim(); if (v === value) return; if (!v && required) { e.currentTarget.innerText = value; return } onSave(v) }}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur() } }}
    >{value}</Tag>
  )
}

const DOT: Record<StepState, string> = { unbuilt: "gap", missing: "gap", pending: "", flagged: "warn", failed: "bad", passed: "ok" }
const PERSON_FIELDS: [keyof Person, string][] = [
  ["background", "Who they are"], ["wants", "What they want"], ["context", "When and where they use it"],
  ["frustrations", "What gets in their way"], ["may", "What they may do"], ["mayNot", "What they may not"],
]

export function PeopleFlowsTab({ projectId }: { projectId: string }) {
  const flows = useJson<FlowsData>(`/api/projects/${projectId}/people`)
  const fresh = useFresh(projectId)
  const walked = useJson<{ walks: (StoredWalk & { line: string })[]; coverage: (Coverage & { steps: (FlowCover & { line: string }) | null })[] }>(`/api/projects/${projectId}/gates/walks`)
  const [walkOpen, setWalkOpen] = useState<string | null>(null)
  const [doc, setDoc] = useState<FlowDoc | null>(null)
  const [log, setLog] = useState<LogEntry[]>([])
  const [saving, setSaving] = useState<"" | "saving" | "saved">("")
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<"flow" | "page">("flow")
  // A use case's steps as cards (to edit) or as a drawing (to see the whole of it). Owner, 2026-11-16: "people and
  // flows also needs the same react flow ability for visualization ... along with the pictures that are there".
  const [stepsAs, setStepsAs] = useState<"cards" | "drawing">("cards")
  const stepsRow = useRef<HTMLDivElement>(null)
  const [personId, setPersonId] = useState<string | null>(null)
  const [flowId, setFlowId] = useState<string | null>(null)
  const [personaId, setPersonaId] = useState<string | null>(null)
  const [route, setRoute] = useState<string | null>(null)
  const pagesByRoute = usePages(projectId, flows.data?.pages, doc ?? flows.data?.doc, route)
  const [removing, setRemoving] = useState<string | null>(null)
  const docRef = useRef<FlowDoc | null>(null), versionRef = useRef(-1), chain = useRef<Promise<void>>(Promise.resolve())
  /** The document as it was before each change made on this visit, newest last: what Undo goes back to. */
  const past = useRef<FlowDoc[]>([])
  const [undoable, setUndoable] = useState(0)
  /** The version last saved on this visit: "What is missing" reloads on it (walk 2026-11-24: it kept the gaps from page load). */
  const [savedVersion, setSavedVersion] = useState(0)
  // Take the server's copy when it is first loaded, and again whenever it is a different version from ours.
  useEffect(() => {
    const d = flows.data
    if (!d || d.version === versionRef.current) return
    versionRef.current = d.version; docRef.current = d.doc
    setDoc(d.doc); setLog(d.log)
  }, [flows.data])

  const can = !!flows.data?.canEdit
  const reload = flows.reload
  /** Change the document: the page shows it at once, and it is saved in the order the changes were made. */
  const put = useCallback((next: FlowDoc) => {
    docRef.current = next
    setDoc(next); setSaving("saving"); setError(null)
    chain.current = chain.current.then(async () => {
      try {
        const res = await fetch(`/api/projects/${projectId}/people`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ doc: docRef.current, baseVersion: versionRef.current }) })
        const j = await res.json().catch(() => null)
        if (!res.ok) throw Object.assign(new Error(j?.error || `Could not save (${res.status})`), { status: res.status })
        if (j.version !== versionRef.current) setLog((l) => [{ version: j.version, actor: j.actor === "agent" ? "agent" as const : "owner" as const, lines: j.lines, at: new Date().toISOString() }, ...l].slice(0, 40))
        versionRef.current = j.version
        setSavedVersion(j.version)
        setSaving("saved")
      } catch (e) {
        setSaving("")
        setError(e instanceof Error ? e.message : "Could not save")
        // Refused: what is on the page is not what is stored. Show what is stored, and forget what could be undone:
        // those copies were made from a page that is no longer true.
        versionRef.current = -1
        past.current = []; setUndoable(0)
        reload()
      }
    })
  }, [projectId, reload])
  const edit = useCallback((change: (d: FlowDoc) => void) => {
    if (!docRef.current) return
    const next: FlowDoc = structuredClone(docRef.current)
    change(next)
    past.current = [...past.current, docRef.current].slice(-30); setUndoable(past.current.length)
    put(next)
  }, [put])
  /** Put the document back as it was before the last change made on this visit. Saved like any other change. */
  const undo = useCallback(() => {
    const prev = past.current[past.current.length - 1]
    if (!prev) return
    past.current = past.current.slice(0, -1); setUndoable(past.current.length)
    put(structuredClone(prev))
  }, [put])

  const records = useMemo(() => Object.fromEntries(Object.entries(pagesByRoute).map(([r, p]) => [r, { list: p.checklist, results: p.results } as PageRecord])), [pagesByRoute])
  const routes = flows.data?.pages.map((p) => p.route) ?? []
  const curRoute = route && routes.includes(route) ? route : routes[0] ?? null
  const curPage = curRoute ? pagesByRoute[curRoute] : undefined
  const freshOf = (r: string | null | undefined) => (r ? fresh?.pages.find((p) => p.route === r) : undefined)

  /** What to say on a step's picture: why there is none, or that it shows the page and not the part. */
  const picWord = (ref: ControlRef | null | undefined, has: boolean): string | null => {
    if (!ref) return "Not built yet"
    const at = pageForStep(pagesByRoute, ref.route, (p) => !!findControl(p.checklist, ref))
    if (!at) return "This page has not been scanned yet"
    const hit = at.found ? findControl(at.page.checklist, ref) : null
    const shot = hit && shotAt(hit.view, hit.control.x + hit.control.w / 2, hit.control.y + hit.control.h / 2)
    if (has && hit && !(shot && imageOf(at.page, `${hit.view.key}@${shot.id}`))) return "The page: this part has no picture of its own"
    if (!at.found) return has ? "The page: this part was not in its latest scan" : "Not in the latest scan"
    return has ? null : "No screenshot of this step yet"
  }

  if (flows.loading && !doc) return <Loading what="people and flows" />
  if (flows.error && !doc) return <Failed what="people and flows" error={flows.error} retry={flows.reload} />
  if (!doc) return null

  const person = doc.people.find((p) => p.id === personId) ?? doc.people[0] ?? null
  const mine = person ? doc.flows.filter((f) => f.who === person.id) : []
  const flow = mine.find((f) => f.id === flowId) ?? mine[0] ?? null
  const ways = person ? doc.personas.filter((q) => q.who === person.id) : []
  const persona = ways.find((q) => q.id === personaId) ?? null
  const span = persona && flow ? persona.at[flow.id] : undefined
  const scores = doc.flows.map((f) => scoreFlow(records, f))
  const total = (k: "n" | "ok" | "gap") => scores.reduce((t, s) => t + s[k], 0)
  const loose = curPage ? orphans(curPage.route, curPage.checklist, doc) : []
  const waiting = waitingForReview(doc)
  const allIds = () => [...doc.people, ...doc.personas, ...doc.flows, ...doc.areas, ...doc.flows.flatMap((f) => everyStep(f)), ...doc.flows.flatMap((f) => f.steps.flatMap((s) => s.ways ?? []))].map((x) => x.id)
  const seed = Date.now() % 100000

  const imageOf = (page: PageData, key: string) => page.images.find((i) => i.kind === "view" && i.key === key)?.url
  const piecesOf = (page: PageData, v: View): Piece[] => (v.shots ?? []).flatMap((sh) => { const url = imageOf(page, `${v.key}@${sh.id}`); return url ? [{ ...sh, url }] : [] })
  /** A real screenshot cut around a control. A large card is shown from its top-left corner at a size that can be read. */
  const pictureOf = (ref: ControlRef | null | undefined, w = 420, h = 230): React.CSSProperties | null => {
    const at = ref ? pageForStep(pagesByRoute, ref.route, (p) => !!findControl(p.checklist, ref)) : null
    if (!at) return null
    const page = at.page, hit = findControl(page.checklist, ref)
    const c = hit?.control, shot = hit && c ? shotAt(hit.view, c.x + c.w / 2, c.y + c.h / 2) : null, url = hit && shot && imageOf(page, `${hit.view.key}@${shot.id}`)
    if (!c || !shot || !url) {
      // The part itself has no picture: the top of its page, said to be the page (wholePage), is better than a blank.
      const v = page.checklist.views.find((x) => x.key === "page"), first = v && piecesOf(page, v)[0]
      return first ? { backgroundImage: `url("${first.url}")`, backgroundSize: "cover", backgroundPosition: "top left" } : null
    }
    const cw = Math.min(c.w, 520), ch = Math.min(c.h, 260), z = Math.min(1, w / (cw + 200)), cx = shot.x + c.x - (shot.ax ?? 0) + cw / 2, cy = shot.y + c.y - shot.at + ch / 2
    return { backgroundImage: `url("${url}")`, backgroundSize: `${shot.vw * z}px ${shot.vh * z}px`, backgroundPosition: `${-(cx * z - w / 2)}px ${-(cy * z - h / 2)}px` }
  }
  /** Every control an agent has scanned, to point a step at. */
  const choices = Object.values(pagesByRoute).flatMap((p) => p.checklist.views.flatMap((v) => v.controls.map((c) => ({ ref: refOf(p.route, v, c), text: `${c.n}. ${c.label.slice(0, 44)} (${c.kind.toLowerCase()}${v.key === "page" ? "" : `, in ${v.name.replace("Opened by ", "").toLowerCase()}`})`, route: p.route }))))
  const controlPick = (value: ControlRef | null | undefined, label: string, onPick: (r: ControlRef | null) => void) => {
    const at = choices.findIndex((c) => sameRef(c.ref, value))
    return (
      <select className="opx-pf-pick" aria-label={label} disabled={!can} value={at >= 0 ? String(at) : value ? "gone" : ""} onChange={(e) => onPick(e.target.value === "" ? null : choices[Number(e.target.value)]?.ref ?? null)}>
        <option value="">Nothing on the page does this yet</option>
        {value && at < 0 && <option value="gone">{value.label} (not in the latest scan)</option>}
        {routes.map((r) => <optgroup key={r} label={r}>{choices.map((c, i) => (c.route === r ? <option key={i} value={i}>{c.text}</option> : null))}</optgroup>)}
      </select>
    )
  }

  const addPerson = () => edit((d) => { const id = freshId("p", allIds(), seed); d.people.push({ id, name: "New person", background: "", wants: "", context: "", frustrations: "", may: "", mayNot: "", basis: "Added by you." }); setPersonId(id); setFlowId(null); setPersonaId(null)
    // The new person's name is ready to type over (walk 2026-11-24: nothing was focused and "New person" had to be found).
    setTimeout(() => { const el = document.querySelector<HTMLElement>('.opx-pf-head [aria-label="Person"]'); if (!el) return; el.focus(); const r = document.createRange(); r.selectNodeContents(el); const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(r) }, 50)
  })
  const addFlow = () => person && edit((d) => { const id = freshId("f", allIds(), seed); d.flows.push({ id, who: person.id, name: "New use case", lens: "", steps: [{ id: freshId("s", allIds(), seed + 1), does: "First step", expects: "", data: "", ref: null }] }); setFlowId(id) })
  const addWay = () => person && edit((d) => { const id = freshId("q", allIds(), seed); d.personas.push({ id, who: person.id, name: "New way of using it", habit: "", cares: "", at: {} }); setPersonaId(id) })
  const removePerson = (id: string) => edit((d) => {
    const gone = new Set(d.flows.filter((f) => f.who === id).map((f) => f.id)), ways = new Set(d.personas.filter((q) => q.who === id).map((q) => q.id))
    d.people = d.people.filter((p) => p.id !== id); d.flows = d.flows.filter((f) => !gone.has(f.id)); d.personas = d.personas.filter((q) => !ways.has(q.id))
    for (const a of d.areas) for (const k of Object.keys(a.does)) if (ways.has(k)) delete a.does[k]
    setRemoving(null); setPersonId(null)
  })
  const inFlow = (fn: (steps: Step[], d: FlowDoc) => void) => flow && edit((d) => { const f = d.flows.find((x) => x.id === flow.id); if (f) fn(f.steps, d) })
  /** Where the chosen persona starts or stops in this use case. Moving one end past the other moves both. */
  const setSpan = (i: number, end: 0 | 1) => persona && flow && edit((d) => {
    const q = d.personas.find((x) => x.id === persona.id); if (!q) return
    const cur = q.at[flow.id] ?? [i, i]
    q.at[flow.id] = end === 0 ? [i, Math.max(i, cur[1])] : [Math.min(i, cur[0]), i]
  })

  /**
   * What happened when an agent tried to do this as a person would. A script checks what it was told to; a walk finds
   * the step that is missing and the action that could not be found.
   */
  const walkBox = (useCase: string | null, name: string) => {
    const all = walked.data?.walks ?? [], mine = all.filter((w) => (useCase ? w.useCase === useCase : !w.useCase || !doc.flows.some((f) => f.id === w.useCase)))
    if (!useCase && !mine.length) return null
    const cov = useCase ? walked.data?.coverage.find((c) => c.useCase === useCase) : null
    return (
      <div className="opx-pf-box">
        <h4>{useCase ? "Walked as a user" : "Goals walked outside any use case"}</h4>
        {mine.length === 0 && <span className="opx-muted">Nobody has tried to do "{name}" from start to finish yet. Until an agent walks it as a person would, the steps above are checked one by one but the journey is not.</span>}
        {cov?.state === "stale" && <span className="opx-muted">The last walk was on an older build; what it showed may no longer hold.</span>}
        {/* Step by step (owner, 2026-11-23: partial walks and other ways through): which steps and ways are still owed a walk. */}
        {mine.length > 0 && cov?.steps && <span className="opx-muted" data-testid="walk-coverage">{cov.steps.line}</span>}
        <ul>
          {mine.slice(0, 6).map((w) => (
            <li key={w.id}>
              <button type="button" className="opx-pf-walk" aria-expanded={walkOpen === w.id} onClick={() => setWalkOpen(walkOpen === w.id ? null : w.id)}>
                <span className={`opx-pf-dot ${w.outcome === "reached" ? (w.findings.length ? "warn" : "ok") : "bad"}`} /><b>{useCase ? w.line : `${w.goal}: ${w.line}`}</b>
                <small>{ago(w.at)} · {w.actor === "owner" ? "you" : "an agent"}{w.persona ? ` · as ${doc.personas.find((q) => q.id === w.persona)?.name ?? w.persona}` : ""}{w.cold ? "" : " · knew the way beforehand"}</small>
              </button>
              {walkOpen === w.id && (
                <div className="opx-pf-walkin">
                  {w.why && <span><small>Why it stopped</small>{w.why}</span>}
                  <ol>{w.steps.map((st, i) => <li key={i} className={st.ok ? "" : "off"}><b>{st.did}</b><span className="opx-muted">{st.expected ? `Expected: ${st.expected}. ` : ""}Saw: {st.saw}</span></li>)}</ol>
                  {lowScores(w).length > 0 && <div className="opx-pf-six">{lowScores(w).map((x) => <span key={x.lens} className={x.score < SHIP_FLOOR ? "low" : ""} title={LENS[x.lens].asks}><b>{x.score}</b> {LENS[x.lens].name}<small>{x.note}</small>{lensLaws(x.lens).length > 0 && <small className="opx-muted">Judged by {lensLaws(x.lens).join(", ")}</small>}</span>)}</div>}
                  {w.findings.length > 0 && <ul>{w.findings.map((f, i) => (
                    <li key={i}><b>{KIND_WORD[f.kind]}: {f.what}</b><span className="opx-muted">{f.suggest ? `Would help: ${f.suggest}. ` : ""}{handledBy(f, w.scores).how}</span>
                      {can && f.kind === "gap" && useCase && !doc.flows.find((x) => x.id === useCase)?.steps.some((x) => x.does === f.what) && <button type="button" className="opx-pf-add" onClick={() => edit((d) => { d.flows.find((x) => x.id === useCase)?.steps.push({ id: freshId("s", allIds(), seed), does: f.what, expects: f.suggest ?? "", data: "", ref: null, note: "Found on a walk." }) })}>Add it as a step that is not built</button>}</li>
                  ))}</ul>}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
  }

  const flowView = () => {
    if (!person) return null
    if (!flow) return <p className="opx-muted">No use case is written for {person.name.toLowerCase()} yet. That is the first thing to settle.{can && <> <button type="button" className="opx-pf-add" onClick={addFlow}>Add a use case</button></>}</p>
    const states = flow.steps.map((s) => stepState(records, s))
    // A step that is a choice lists its ways on: each named, its own steps, and whether it ends the use case or comes back.
    const choiceBox = (s: Step, i: number) => {
      const ways = s.ways ?? []
      if (!ways.length) return null
      const inWay = (k: number, fn: (w: NonNullable<Step["ways"]>[number], d: FlowDoc) => void) => inFlow((steps, d) => { const w = steps[i].ways?.[k]; if (w) fn(w, d) })
      return (
        <div className="opx-pf-choice" role="group" aria-label={`Step ${i + 1}: the ways on`}>
          <small>A choice. The ways on from here</small>
          {ways.map((w, k) => (
            <div key={w.id} className="opx-pf-wayon">
              <div className="opx-pf-wayhead"><span className="opx-pf-num">{"ABCD"[k]}</span><Ed as="b" value={w.label} label={`Step ${i + 1}, way ${"ABCD"[k]}: its name`} required can={can} onSave={(v) => inWay(k, (x) => { x.label = v })} /></div>
              {w.steps.map((x, m) => (
                <div key={x.id} className="opx-pf-waystep">
                  <Ed as="div" value={x.does} label={`Way ${"ABCD"[k]}, step ${m + 1}: what they do`} required can={can} onSave={(v) => inWay(k, (y) => { y.steps[m].does = v })} />
                  {controlPick(x.ref, `Way ${"ABCD"[k]}, step ${m + 1}: the control that does it`, (r) => inWay(k, (y) => { y.steps[m].ref = r }))}
                  {can && <button type="button" className="opx-pf-x" aria-label={`Way ${"ABCD"[k]}, step ${m + 1}: remove it`} onClick={() => inWay(k, (y) => { y.steps.splice(m, 1) })}>Remove</button>}
                </div>
              ))}
              {can && (
                <div className="opx-pf-tools">
                  <button type="button" aria-label={`Way ${"ABCD"[k]}: add a step to it`} onClick={() => inWay(k, (y) => { y.steps.push({ id: freshId("s", allIds(), seed), does: "New step: say what the person does", expects: "", data: "", ref: null }) })}>Add a step</button>
                  <button type="button" aria-pressed={w.ends} aria-label={`Way ${"ABCD"[k]}: ${w.ends ? "it ends the use case; make it come back to the next step" : "it comes back to the next step; make it end the use case"}`} onClick={() => inWay(k, (y) => { y.ends = !y.ends })}>{w.ends ? "Ends the use case" : "Comes back to the next step"}</button>
                  {ways.length > 2 && <button type="button" aria-label={`Way ${"ABCD"[k]}: remove it`} onClick={() => inFlow((steps) => { steps[i].ways!.splice(k, 1) })}>Remove this way</button>}
                </div>
              )}
              {!can && <small className="opx-muted">{w.ends ? "Ends the use case" : "Comes back to the next step"}</small>}
            </div>
          ))}
          {can && (
            <div className="opx-pf-tools">
              {ways.length < MAX_WAYS && <button type="button" aria-label={`Step ${i + 1}: add another way on`} onClick={() => inFlow((steps) => { steps[i].ways!.push({ id: freshId("w", allIds(), seed), label: "Another way", ends: true, steps: [] }) })}>Add a way</button>}
              <button type="button" aria-label={`Step ${i + 1}: no longer a choice`} onClick={() => inFlow((steps) => { delete steps[i].ways })}>No longer a choice</button>
            </div>
          )}
        </div>
      )
    }
    return (
      <div className="opx-pf-two">
        <div className="opx-pf-col">
          <h3 className="opx-pf-h">What they come to do</h3>
          {mine.map((f) => { const s = scoreFlow(records, f); return (
            <button type="button" key={f.id} className={`opx-pf-row${f.id === flow.id ? " on" : ""}`} onClick={() => setFlowId(f.id)}>
              <b>{f.name}</b>
              {!isReviewed(f) && <small data-testid="row-waiting">{can ? "Waiting for your review" : "Waiting for the owner's review"}</small>}
              <small>{s.ok} of {s.n} steps verified{s.bad ? `, ${s.bad} failing` : ""}{s.gap ? `, ${s.gap} with nothing behind ${s.gap === 1 ? "it" : "them"}` : ""}</small>
              {s.n > 0 && <span className="opx-pf-bar"><i className="ok" style={{ width: `${(s.ok / s.n) * 100}%` }} /><i className="bad" style={{ width: `${(s.bad / s.n) * 100}%` }} /><i className="gap" style={{ width: `${(s.gap / s.n) * 100}%` }} /></span>}
            </button>
          ) })}
          {can && <button type="button" className="opx-pf-add" onClick={addFlow}>Add a use case</button>}
          <div className="opx-pf-box"><h4>Asking for a feature</h4><span className="opx-muted">Add a step where the new thing belongs and leave it pointing at nothing. It shows as not built, and counts against this use case until something on the page does it.</span></div>
        </div>
        <div className="opx-pf-flow">
          <div>
            <div className="opx-pf-head"><Ed as="h3" value={flow.name} label="Use case name" required can={can} onSave={(v) => edit((d) => { d.flows.find((x) => x.id === flow.id)!.name = v })} />
              {can && <button type="button" className="opx-btn sm" onClick={() => edit((d) => { d.flows = d.flows.filter((x) => x.id !== flow.id); for (const q of d.personas) delete q.at[flow.id]; setFlowId(null) })}>Remove this use case</button>}</div>
            <div className="opx-pf-ways" data-testid="use-case-review">
              <small>Proposed by {proposedByOf(flow) === OWNER ? (can ? "you" : "the owner") : proposedByOf(flow)}</small>
              {isReviewed(flow)
                ? <><span className="opx-pf-tag">{can ? "Reviewed by you" : "Reviewed by the owner"}{flow.reviewedFrom ? ` from the inbox, ${fmtDate(flow.reviewedFrom.at)}` : ""}</span>{can && <button type="button" className="opx-btn sm" aria-label={`Mark "${flow.name}" not reviewed`} onClick={() => edit((d) => { d.flows = markReviewed(d, flow.id, false).flows })}>Mark not reviewed</button>}</>
                : <><span className="opx-pf-tag">{can ? "Waiting for your review" : "Waiting for the owner's review"}</span>{can && <button type="button" className="opx-btn sm" aria-label={`Mark "${flow.name}" reviewed`} onClick={() => edit((d) => { d.flows = markReviewed(d, flow.id, true).flows })}>Mark reviewed</button>}</>}
            </div>
            {!isReviewed(flow) && (flow.sinceReview?.length ?? 0) > 0 && (
              <div className="opx-pf-box" data-testid="since-review">
                <h4>Changed since {can ? "you" : "the owner"} reviewed it</h4>
                <ul>{flow.sinceReview!.map((line, i) => <li key={i}>{line}</li>)}</ul>
              </div>
            )}
            <div className="opx-pf-lens"><small>Why {person.name.toLowerCase()} does this, and what they look for</small><Ed as="div" value={flow.lens} hint="Say how their background shapes what they want here." label="Why they do this" can={can} onSave={(v) => edit((d) => { d.flows.find((x) => x.id === flow.id)!.lens = v })} /></div>
            <div className="opx-pf-ways"><small>Seen as</small>
              {ways.map((q) => <button type="button" key={q.id} className={`opx-pf-way${q.id === persona?.id ? " on" : ""}`} onClick={() => setPersonaId(q.id)}>{q.name}</button>)}
              <button type="button" className={`opx-pf-way${!persona ? " on" : ""}`} onClick={() => setPersonaId(null)}>Everyone</button>
              {can && <button type="button" className="opx-pf-add" onClick={addWay}>Add a way of using it</button>}
            </div>
            {persona && (
              <div className="opx-pf-persona">
                <Ed as="b" value={persona.name} label="Persona name" required can={can} onSave={(v) => edit((d) => { d.personas.find((x) => x.id === persona.id)!.name = v })} />
                <span><small>Habit</small><Ed value={persona.habit} hint="How and how often they use it" label="Habit" can={can} onSave={(v) => edit((d) => { d.personas.find((x) => x.id === persona.id)!.habit = v })} /></span>
                <span><small>Cares about</small><Ed value={persona.cares} hint="The one thing they are here for" label="What they care about" can={can} onSave={(v) => edit((d) => { d.personas.find((x) => x.id === persona.id)!.cares = v })} /></span>
                <span className="opx-muted">{span ? `Starts at step ${span[0] + 1}, usually stops at step ${span[1] + 1}.` : "Where they start and stop in this use case is not set. Use the buttons on a step."}</span>
                {can && <button type="button" className="opx-btn sm" aria-label={`Remove the way of using it: ${persona.name}`} onClick={() => edit((d) => { d.personas = d.personas.filter((x) => x.id !== persona.id); for (const a of d.areas) delete a.does[persona.id]; setPersonaId(null) })}>Remove</button>}
              </div>
            )}
          </div>
          <div className="opx-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8, margin: "10px 0 6px" }}>
            <Seg value={stepsAs} label="How to show the steps" options={[["cards", "Steps as cards"], ["drawing", "Steps as a drawing"]]} onChange={setStepsAs} />
            {stepsAs === "drawing" && <small className="opx-muted">Press a step to open its card. Steps are changed on the cards.</small>}
          </div>
          {stepsAs === "drawing" && (
            <UseCaseFlow name={flow.name} flow={flow}
              describe={(s) => { const i = flow.steps.indexOf(s), st = stepState(records, s); return { id: s.id, does: s.does, expects: s.expects, state: STEP_WORD[st], dot: DOT[st], picture: pictureOf(s.ref, 264, 132), noPicture: picWord(s.ref, false) ?? "", pictureNote: picWord(s.ref, true), tag: span && i >= 0 && i === span[0] ? "Starts here" : span && i >= 0 && i === span[1] ? "Usually stops here" : null, out: !!span && i >= 0 && (i < span[0] || i > span[1]) } }}
              onOpen={(id) => { const i = flow.steps.findIndex((s) => s.id === id || (s.ways ?? []).some((w) => w.steps.some((x) => x.id === id))); setStepsAs("cards"); window.setTimeout(() => { const el = stepsRow.current?.children[i] as HTMLElement | undefined; el?.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior }); el?.focus?.() }, 60) }} />
          )}
          <div className="opx-pf-steps" ref={stepsRow} hidden={stepsAs !== "cards"}>
            {flow.steps.map((s, i) => {
              const st = states[i], pic = pictureOf(s.ref), out = !!span && (i < span[0] || i > span[1])
              const set = (k: "does" | "expects" | "data") => (v: string) => inFlow((steps) => { steps[i][k] = v })
              return (
                <div key={s.id} className={`opx-pf-step${out ? " out" : ""}${st === "unbuilt" ? " fresh" : ""}`}>
                  <div className="opx-pf-pic" style={pic ?? undefined}>{pic ? (picWord(s.ref, true) && <span className="opx-pf-picnote">{picWord(s.ref, true)}</span>) : picWord(s.ref, false)}</div>
                  <div className="opx-pf-shead"><span className="opx-pf-num">{i + 1}</span><Ed as="b" value={s.does} label={`Step ${i + 1}: what they do`} required can={can} onSave={set("does")} />
                    {span && i === span[0] && <span className="opx-pf-tag">Starts here</span>}{span && i === span[1] && <span className="opx-pf-tag">Usually stops here</span>}</div>
                  <div><small>Expects</small><Ed as="div" value={s.expects} hint="What they expect to happen" label={`Step ${i + 1}: what they expect`} can={can} onSave={set("expects")} /></div>
                  <div><small>Its content</small><Ed as="div" value={s.data} hint="Typed in, worked out, or an action" label={`Step ${i + 1}: where its content comes from`} can={can} onSave={set("data")} /></div>
                  <div><small>What on the page does it</small>{controlPick(s.ref, `Step ${i + 1}: the control that does it`, (r) => inFlow((steps) => { steps[i].ref = r }))}</div>
                  {choiceBox(s, i)}
                  {can && (
                    <div className="opx-pf-tools">
                      {!s.ways?.length && <button type="button" aria-label={`Step ${i + 1}: make it a choice with ways on`} onClick={() => inFlow((steps) => { steps[i].ways = [
                        { id: freshId("w", allIds(), seed), label: "Goes on", ends: false, steps: [] },
                        { id: freshId("w", [...allIds(), freshId("w", allIds(), seed)], seed), label: "Stops here", ends: true, steps: [] },
                      ] })}>Make it a choice</button>}
                      <button type="button" aria-label={`Step ${i + 1}: move it earlier`} disabled={i === 0} onClick={() => inFlow((steps) => { const [x] = steps.splice(i, 1); steps.splice(i - 1, 0, x) })}>Earlier</button>
                      <button type="button" aria-label={`Step ${i + 1}: move it later`} disabled={i === flow.steps.length - 1} onClick={() => inFlow((steps) => { const [x] = steps.splice(i, 1); steps.splice(i + 1, 0, x) })}>Later</button>
                      <button type="button" aria-label={`Step ${i + 1}: add a step after it`} onClick={() => inFlow((steps, d) => { steps.splice(i + 1, 0, { id: freshId("s", allIds(), seed), does: "New step: say what the person does", expects: "", data: "", ref: null }); shiftSpans(d.personas, flow.id, i + 1, "inserted") })}>Add a step after</button>
                      <button type="button" aria-label={`Step ${i + 1}: remove it`} disabled={flow.steps.length === 1} onClick={() => inFlow((steps, d) => { steps.splice(i, 1); shiftSpans(d.personas, flow.id, i, "removed") })}>Remove</button>
                      {persona && <><button type="button" aria-label={`Step ${i + 1}: ${persona.name} starts here`} onClick={() => setSpan(i, 0)}>Starts here</button><button type="button" aria-label={`Step ${i + 1}: ${persona.name} stops here`} onClick={() => setSpan(i, 1)}>Stops here</button></>}
                    </div>
                  )}
                  <div className="opx-pf-state"><span className={`opx-pf-dot ${DOT[st]}`} />{STEP_WORD[st]}</div>
                </div>
              )
            })}
          </div>
          {flow.steps.some((s) => (s.ways?.length ?? 0) >= 2) && (
            <div className="opx-pf-box" data-testid="paths-to-walk">
              <h4>Paths to walk</h4>
              <span className="opx-muted">Every way through a choice is walked and proved on its own. The use case is proved when every path is.</span>
              <ul>{pathsOf(flow).map((p) => { const st = p.steps.map((x) => stepState(records, x)), ok = st.filter((x) => x === "passed").length; return (
                <li key={p.name}><b>{p.name}</b><span className="opx-muted">{p.steps.length} step{p.steps.length === 1 ? "" : "s"}, {ok} verified · {p.ends === "left" ? "the person stops before the end" : "reaches the end"}</span></li>
              ) })}</ul>
            </div>
          )}
          {walkBox(flow.id, flow.name)}
          <div className="opx-pf-box">
            <h4>What this use case asks of the build</h4>
            <ul>
              {flow.steps.map((s, i) => (states[i] === "unbuilt" ? <li key={s.id}><b>Missing: {s.does.toLowerCase()}</b><span className="opx-muted">Nothing on the page does this yet.</span></li> : states[i] === "missing" ? <li key={s.id}><b>Gone: {s.ref?.label}</b><span className="opx-muted">It was on the page and the latest scan did not find it.</span></li> : states[i] === "failed" ? <li key={s.id}><b>Being fixed: {s.ref?.label}</b><span className="opx-muted">An error. You are not asked about it.</span></li> : null))}
              {states.every((x) => x !== "unbuilt" && x !== "missing" && x !== "failed") && <li className="opx-muted">Every step has something on the page that does it, and none is failing.</li>}
            </ul>
          </div>
        </div>
      </div>
    )
  }

  const pageView = () => {
    if (!curRoute) return <p className="opx-muted">No page of this project has been scanned yet, so there is nothing to compare users on. A scan lists what is on a page; the comparison is written over that.</p>
    const areas = doc.areas.filter((a) => a.route === curRoute), cols = doc.personas
    const pageV = curPage?.checklist.views.find((v) => v.key === "page"), pieces = curPage && pageV ? piecesOf(curPage, pageV) : []
    const marks = areas.map((a) => (curPage ? findControl(curPage.checklist, a.ref)?.control : undefined))
    return (
      <div className="opx-pf-two page">
        <div>
          {pageV && pieces.length > 0 ? (
            <div className="opx-pf-pagepic"><Shots view={pageV} pieces={pieces} />{marks.map((c, i) => (c && pageV ? <b key={areas[i].id} className="opx-pf-mark" style={{ left: `${((c.x + Math.min(c.w, 300) / 2) / pageV.w) * 100}%`, top: `${((c.y + Math.min(c.h, 120) / 2) / pageV.h) * 100}%` }}>{i + 1}</b> : null))}</div>
          ) : <div className="opx-empty">No screenshot of {curRoute} is stored.</div>}
          {freshOf(curRoute) && <p className={`opx-pf-age ${freshOf(curRoute)!.state}`} data-testid="picture-age">{freshOf(curRoute)!.line}</p>}
          <small className="opx-muted" style={{ display: "block", marginTop: 6 }}>The real page, from its screenshots. The numbers match the rows beside it.</small>
        </div>
        <div className="opx-pf-flow">
          <div><h3 className="opx-pf-h">{curRoute}, part by part</h3><span className="opx-muted">Each row is a part of the page. Each column is a way of using it. Reading down a column is that user's path. Reading across a row shows who that part is for, which is what decides where it goes and how big it is.</span></div>
          {cols.length === 0 ? <p className="opx-muted">There is no way of using it written down yet. Add one under a use case ("Seen as"), and it becomes a column here.</p> : (
            <div className="opx-pf-cmp" style={{ gridTemplateColumns: `minmax(170px,1.1fr) repeat(${cols.length},minmax(140px,1fr)) minmax(180px,1.2fr)` }}>
              <div className="h">Part of the page</div>{cols.map((q) => <div className="h" key={q.id}>{q.name}<small>{doc.people.find((p) => p.id === q.who)?.name}</small></div>)}<div className="h">What that means for the design</div>
              {areas.map((a, ai) => {
                const cells = cols.map((q) => ({ persona: q.name, text: a.does[q.id] ?? "" }))
                return [
                  <div className="r" key={a.id}><span className="opx-pf-num">{ai + 1}</span><Ed value={a.name} label="Part of the page" required can={can} onSave={(v) => edit((d) => { d.areas.find((x) => x.id === a.id)!.name = v })} />
                    {can && <button type="button" className="opx-pf-x" aria-label={`Remove ${a.name}`} onClick={() => edit((d) => { d.areas = d.areas.filter((x) => x.id !== a.id) })}>Remove</button>}</div>,
                  ...cols.map((q, k) => <div key={a.id + q.id} className={`c ${cellKind(cells[k].text)}`}><Ed value={cells[k].text} hint="Not used" label={`${a.name}, for ${q.name}`} can={can} onSave={(v) => edit((d) => { const x = d.areas.find((y) => y.id === a.id)!; if (v) x.does[q.id] = v; else delete x.does[q.id] })} /></div>),
                  <div className="m opx-muted" key={a.id + "m"}>{areaMeaning(cells)}</div>,
                ]
              })}
            </div>
          )}
          {can && curPage && (
            <div className="opx-pf-ways"><small>Add a part of the page</small>
              {controlPick(null, "Add a part of the page, by the control or card that marks it", (r) => { if (r) edit((d) => { d.areas.push({ id: freshId("a", allIds(), seed), route: r.route, name: r.label.slice(0, 60), ref: r, does: {} }) }) })}</div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="opx-pf">
      {fresh?.line && <p className={`opx-pf-age ${fresh.behind ? "behind" : "current"}`} data-testid="pictures-line" style={{ margin: "0 4px" }}>{fresh.line}</p>}
      <section className="opx-sec opx-pf-top">
        <span className="opx-muted"><b>{doc.people.length}</b> {doc.people.length === 1 ? "person" : "people"} · <b>{doc.flows.length}</b> {doc.flows.length === 1 ? "use case" : "use cases"} · <b>{total("n")}</b> {total("n") === 1 ? "step" : "steps"} · <b>{total("ok")}</b> verified · <b>{total("gap")}</b> with nothing behind {total("gap") === 1 ? "it" : "them"}{curPage ? <> · <b>{loose.length}</b> {loose.length === 1 ? "control" : "controls"} in no use case</> : null}</span>
        {routes.length > 1 && <select className="opx-pf-pick" aria-label="Page" value={curRoute ?? ""} onChange={(e) => setRoute(e.target.value)}>{routes.map((r) => <option key={r}>{r}</option>)}</select>}
        <span className="opx-muted opx-pf-save" role="status">{error ? error : saving === "saving" ? "Saving" : saving === "saved" ? "Saved" : ""}</span>
        {can && undoable > 0 && <button type="button" className="opx-btn sm" data-testid="people-undo" onClick={undo}>Undo the last change</button>}
      </section>
      <PeopleGaps projectId={projectId} version={Math.max(savedVersion, flows.data?.version ?? 0)} />

      <>
          <section className="opx-sec">
            <div className="opx-pf-who"><small>Who it is for</small>
              {doc.people.length > 0 && <div className="opx-seg" role="tablist" aria-label="Who it is for">{doc.people.map((p) => <button type="button" role="tab" key={p.id} aria-selected={p.id === person?.id} className={p.id === person?.id ? "on" : ""} onClick={() => { setPersonId(p.id); setFlowId(null); setPersonaId(null); setRemoving(null) }}>{p.name} <small>{doc.flows.filter((f) => f.who === p.id).length}</small></button>)}</div>}
              {can && <button type="button" className="opx-pf-add" onClick={addPerson}>Add a person</button>}
            </div>
            {!person ? <p className="opx-muted">Nobody is written down yet. Start with who signs in and what they want; use cases and the checks on each step hang from that.</p> : (
              <>
                <div className="opx-pf-head"><Ed as="h3" value={person.name} label="Person" required can={can} onSave={(v) => edit((d) => { d.people.find((x) => x.id === person.id)!.name = v })} />
                  {can && (removing === person.id
                    ? <span className="opx-pf-ways"><span className="opx-muted">Remove {person.name} with {mine.length} use case{mine.length === 1 ? "" : "s"}?</span><button type="button" className="opx-btn sm danger" onClick={() => removePerson(person.id)}>Remove</button><button type="button" className="opx-btn sm" onClick={() => setRemoving(null)}>Keep</button></span>
                    : <button type="button" className="opx-btn sm" onClick={() => setRemoving(person.id)}>Remove this person</button>)}</div>
                <div className="opx-pf-pgrid">
                  {PERSON_FIELDS.map(([k, label]) => <div key={k}><small>{label}</small><Ed as="div" value={person[k]} label={`${person.name}: ${label.toLowerCase()}`} can={can} onSave={(v) => edit((d) => { d.people.find((x) => x.id === person.id)![k] = v })} /></div>)}
                </div>
                <small className="opx-muted">Where this comes from: <Ed value={person.basis} hint="Your words, the page, or research" label="Where this description comes from" can={can} onSave={(v) => edit((d) => { d.people.find((x) => x.id === person.id)!.basis = v })} /></small>
              </>
            )}
          </section>

          {person && (
            <section className="opx-sec opx-pf-body">
              {doc.flows.length > 0 && (
                <div className="opx-pf-ways" data-testid="review-count">
                  {waiting.length === 0
                    ? <small>{can ? "You have reviewed every use case." : "The owner has reviewed every use case."}</small>
                    : <><small><b>{waiting.length}</b> {waiting.length === 1 ? "use case is" : "use cases are"} waiting for {can ? "your" : "the owner's"} review</small>
                      {waiting.map((f) => <button type="button" key={f.id} className={`opx-pf-way${f.id === flow?.id ? " on" : ""}`} aria-label={`Open the use case "${f.name}", which is waiting for review`} onClick={() => { setPersonId(f.who); setFlowId(f.id); setPersonaId(null); setRemoving(null); setView("flow") }}>{f.name}</button>)}</>}
                </div>
              )}
              <Seg value={view} label="How to look at it" options={[["flow", "By use case"], ["page", "By page, comparing users"]]} onChange={setView} />
              {view === "page" ? pageView() : flowView()}
            </section>
          )}

          {curPage && loose.length > 0 && (
            <section className="opx-sec">
              <h3 className="opx-pf-h">On {curPage.route}, in no use case yet ({loose.length})</h3>
              <span className="opx-muted">Each of these is either part of a use case nobody has written down, or something nobody needs. Settling which is how the feature list becomes complete.</span>
              <div className="opx-pf-loose">{loose.map(({ view: v, control: c }) => <span key={c.n}><b>{c.n}</b> {c.label.slice(0, 34)}<small> {c.kind.toLowerCase()}{v.key !== "page" ? `, in ${v.name.replace("Opened by ", "").toLowerCase()}` : ""}</small></span>)}</div>
            </section>
          )}

          {walkBox(null, "") && <section className="opx-sec">{walkBox(null, "")}</section>}

          <section className="opx-sec">
            <h3 className="opx-pf-h">What changed</h3>
            {log.length === 0 ? <span className="opx-muted">Nothing has been changed yet. Every change made here, by you or an agent, is listed with who made it.</span> : (
              <ul className="opx-pf-log">{log.slice(0, 12).map((l) => <li key={l.version}><small>{ago(l.at)} · {l.actor === "owner" ? "you" : "an agent"}</small><span>{l.lines.slice(0, 4).join(". ")}{l.lines.length > 4 ? `, and ${l.lines.length - 4} more` : ""}.</span></li>)}</ul>
            )}
          </section>
      </>
    </div>
  )
}
