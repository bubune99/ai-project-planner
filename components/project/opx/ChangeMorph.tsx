"use client"

/**
 * A change, watched: the page part moves from before to after, and can be played again as often as wanted.
 *
 * Owner, 2027-01-02, after trying it: "I have the two side by side ones. It just consolidates it more. It's cleaner,
 * so I like especially the fact that I could just replay it as needed." The two pictures stay one press away
 * (ChangePair). A change recorded with copies moves piece by piece; an older one, which has only its two pictures,
 * plays one picture into the other. The drawing is in morph-stage.ts, what moves where in lib/gates/morph-model.ts.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { Images, Maximize2, Pause, Play, RotateCcw, ScanSearch } from "lucide-react"
import type { Copy, Frame, Rect } from "@/lib/gates/copy-model"
import { around, viewFor } from "@/lib/gates/morph-model"
import { sameShape } from "@/lib/gates/picture-diff"
import { ChangePair, compare } from "./ChangePair"
import { STAGE_PAGE, stage, type Stage } from "./morph-stage"

/** How long one step moves, and how long it rests before the first and between two. */
const MOVE = 1400, REST = 700

type Pictures = { before: string | null; after: string | null }
interface Loaded { frames: Frame[]; marked?: Rect[][]; note?: string }

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((ok, no) => { const img = new Image(); img.onload = () => ok(img); img.onerror = () => no(new Error("The pictures could not be loaded")); img.src = src })
}
/** The two pictures as two copies with one piece each, and the places their pixels differ. */
async function fromPictures(at: (which: string) => string): Promise<Loaded> {
  const [b, a] = await Promise.all([load(at("before")), load(at("after"))])
  const copy = (img: HTMLImageElement): Copy => {
    // A very wide picture is drawn at 55%, as the two pictures are (picture-fit.ts).
    const k = img.naturalWidth > 1600 ? 0.55 : 1, w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k)
    return { w, h, looks: [{}], images: [img.src], root: { k: "picture", r: [0, 0, w, h], s: 0, i: 0 } }
  }
  const from = copy(b), to = copy(a), diff = compare(b, a)
  // The same shape at another size is drawn at the newer one's size, so only what changed moves.
  if (sameShape(from.w, from.h, to.w, to.h)) { from.w = to.w; from.h = to.h; from.root.r = to.root.r }
  const marks = diff?.verdict === "some" ? diff.boxes.map((x): Rect => [x.x * to.w, x.y * to.h, x.w * to.w, x.h * to.h]) : []
  return { frames: [{ side: "before", say: "", copy: from }, { side: "after", say: "", copy: to }], marked: [marks], ...(diff?.verdict === "same" ? { note: "No visible change between the two pictures." } : {}) }
}

export function ChangeMorph({ projectId, id, title, copies, before, after, onPictureLoad, onPictureError }: Pictures & {
  projectId: string; id: string; title: string; copies: boolean
  onPictureLoad: (e: React.SyntheticEvent<HTMLImageElement>) => void; onPictureError: () => void
}) {
  const [pictures, setPictures] = useState(false)
  const [near, setNear] = useState(false)
  const [data, setData] = useState<Loaded | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [tries, setTries] = useState(0)
  const [at, setAt] = useState(1)
  const [playing, setPlaying] = useState(false)
  const [marks, setMarks] = useState(true)
  const [whole, setWhole] = useState(false)
  const [width, setWidth] = useState(0)
  const [ready, setReady] = useState(0)
  const box = useRef<HTMLDivElement>(null), frame = useRef<HTMLIFrameElement>(null), on = useRef<Stage | null>(null), timer = useRef(0), played = useRef(false)
  const steps = data ? data.frames.length - 1 : 1
  const url = `/api/projects/${projectId}/gates/changes/${id}`

  // Nothing is fetched until the card is almost in view: a project can have a hundred changes.
  useEffect(() => {
    const el = box.current
    if (!el || pictures) return
    const size = new ResizeObserver(() => setWidth(el.clientWidth)); size.observe(el)
    const seen = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) { setNear(true); seen.disconnect() } }, { rootMargin: "400px" }); seen.observe(el)
    return () => { size.disconnect(); seen.disconnect() }
  }, [pictures])

  useEffect(() => {
    if (!near) return
    let gone = false
    const local = (which: string) => `${window.location.origin}${url}/picture?which=${which}`
    const get = async (): Promise<Loaded> => {
      if (!copies) return fromPictures(local)
      const res = await fetch(`${url}/copies`), j = (await res.json().catch(() => null)) as { frames?: Frame[] } | null
      if (res.ok && j?.frames && j.frames.length > 1) return { frames: j.frames }
      return { ...(await fromPictures(local)), note: "The saved copies could not be loaded, so this plays the two pictures." }
    }
    setFailed(null)
    get().then((d) => { if (!gone) { setData(d); setAt(1) } }, (e: unknown) => { if (!gone) setFailed(e instanceof Error ? e.message : "This change could not be loaded") })
    return () => { gone = true }
  }, [near, copies, url, tries])

  const show = useCallback((x: number) => {
    const s = on.current; if (!s) return
    const pos = Math.min(Math.max(x, 0), 1) * steps, step = Math.min(steps - 1, Math.floor(pos))
    s.show(step, pos - step)
  }, [steps])
  const look = (all: boolean) => (data && width && on.current ? viewFor(on.current.size, around(on.current.places.flat()), { w: width, h: Math.min(620, Math.round(window.innerHeight * 0.62)) }, all) : null)
  const place = look(whole), canClose = !!look(false)?.close

  const put = useCallback(() => {
    const doc = frame.current?.contentDocument
    if (!doc?.getElementById("at") || !data) return
    on.current = stage(doc, data.frames.map((f) => f.copy), data.marked)
    setReady((n) => n + 1)
  }, [data])
  useEffect(() => { put() }, [put])
  useEffect(() => { if (ready) show(at) }, [ready, at, show])
  useEffect(() => { on.current?.mark(marks) }, [marks, ready])
  const key = place ? `${place.x} ${place.y} ${place.scale}` : ""
  useEffect(() => { if (place) on.current?.look(place) /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [key, ready])

  const stop = useCallback(() => { window.cancelAnimationFrame(timer.current); setPlaying(false) }, [])
  const play = useCallback((from: number) => {
    window.cancelAnimationFrame(timer.current)
    // Someone who asked their device for less motion gets before, then after, with nothing sliding.
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    let pos = from >= 1 ? 0 : from * steps, rest = REST, last = performance.now()
    setAt(pos / steps); setPlaying(true)
    const tick = (now: number) => {
      const dt = Math.min(now - last, 100); last = now
      if (rest > 0) rest -= dt
      else {
        const end = Math.floor(pos + 1e-6) + 1
        pos = still ? end : Math.min(end, pos + dt / MOVE)
        if (pos >= end) rest = REST
        setAt(pos / steps)
        if (pos >= steps) { setPlaying(false); return }
      }
      timer.current = window.requestAnimationFrame(tick)
    }
    timer.current = window.requestAnimationFrame(tick)
  }, [steps])
  useEffect(() => () => window.cancelAnimationFrame(timer.current), [])

  // It plays by itself once, when most of it is in view, and then rests on After.
  useEffect(() => {
    const el = box.current
    if (!el || !ready || played.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const seen = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting) && !played.current) { played.current = true; seen.disconnect(); play(1) } }, { threshold: 0.6 })
    seen.observe(el)
    return () => seen.disconnect()
  }, [ready, play])

  if (pictures) return (
    <>
      <ChangePair projectId={projectId} id={id} title={title} before={before} after={after} onPictureLoad={onPictureLoad} onPictureError={onPictureError} />
      <div className="opx-ch-diff"><button type="button" className="opx-btn" onClick={() => setPictures(false)}><Play size={14} /> Watch the change</button></div>
    </>
  )
  const pos = at * steps, moment = data?.frames[Math.min(steps, at >= 1 ? steps : Math.ceil(pos - 1e-6))]
  const name = at <= 0 ? "Before" : at >= 1 ? "After" : "Changing"
  const marked = on.current ? on.current.places.flat().length : 0
  return (
    <div className="opx-cm" data-testid="change-morph">
      <div ref={box} className="opx-cm-box" role="img" aria-label={`${name}: ${title}`}>
        {data ? (
          <iframe ref={frame} className="opx-cm-stage" title={`The change: ${title}`} sandbox="allow-same-origin" srcDoc={STAGE_PAGE} onLoad={put} tabIndex={-1} aria-hidden="true"
            style={place ? { width: place.w * place.scale, height: place.h * place.scale } : undefined} />
        ) : failed ? <div className="opx-empty" role="alert">{failed}. <button type="button" className="opx-btn sm" onClick={() => setTries((n) => n + 1)}>Try again</button></div>
          : <div className="opx-cm-wait" role="status">Loading the change</div>}
      </div>
      {data && <>
        <div className="opx-cm-bar">
          <button type="button" className="opx-btn primary" onClick={() => { played.current = true; playing ? stop() : play(at) }}>
            {playing ? <><Pause size={14} /> Pause</> : at >= 1 ? <><RotateCcw size={14} /> Replay</> : <><Play size={14} /> Play</>}
          </button>
          <label className="opx-cm-slide">
            <span>Before</span>
            <input type="range" min={0} max={1000} value={Math.round(at * 1000)} aria-label={`From before to after: ${title}`} aria-valuetext={`${name}${moment?.say ? `: ${moment.say}` : ""}`} onChange={(e) => { played.current = true; stop(); setAt(Number(e.target.value) / 1000) }} />
            <span>After</span>
          </label>
        </div>
        {(moment?.say || data.note) && <p className="opx-cm-say">{moment?.say ? <><b>{name}.</b> {moment.say}</> : data.note}</p>}
        <div className="opx-cm-more">
          {marked > 0 && <button type="button" className="opx-btn sm" aria-pressed={marks} onClick={() => setMarks((v) => !v)}><ScanSearch size={13} /> {marks ? "Hide the marks" : "Show what changed"}</button>}
          {canClose && <button type="button" className="opx-btn sm" onClick={() => setWhole((v) => !v)}><Maximize2 size={13} /> {whole ? "Close up on the change" : "Show all of it"}</button>}
          <button type="button" className="opx-btn sm" onClick={() => { stop(); setPictures(true) }}><Images size={13} /> See the two pictures</button>
        </div>
      </>}
      {failed && <div className="opx-cm-more"><button type="button" className="opx-btn sm" onClick={() => setPictures(true)}><Images size={13} /> See the two pictures</button></div>}
    </div>
  )
}
