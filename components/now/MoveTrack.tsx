"use client"

/**
 * Cards that moved, each carried by its picture along the five columns. "Play it back" runs them one after another,
 * oldest first; a card that moves while the page is open slides by itself. With reduced motion nothing slides.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { ago } from "@/components/project/opx/shared"
import type { CardPicture } from "@/lib/work/now-pictures"
import { moverLabel, pathWords, shortProject, STOPS, stopOf, type MoveRow } from "@/lib/work/now-view"
import { cardHref } from "./Working"
import { NowPicture } from "./NowPicture"

const STEP_MS = 900
const left = (stop: number) => stop * 20 + 10
const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches
const stamp = (r: MoveRow) => `${r.key}@${r.at}`

/** Plays rows in turn. `at` is the row being played and how far along its path it is. */
function usePlayback(rows: MoveRow[]) {
  const [now, setNow] = useState<{ queue: string[]; step: number } | null>(null)
  const seen = useRef<Set<string> | null>(null)
  const play = useCallback((list: MoveRow[]) => { if (list.length && !calm()) setNow({ queue: list.map((r) => r.key), step: 0 }) }, [])
  useEffect(() => {
    // The first time everything plays, oldest first; later only what is new since the last look.
    const fresh = rows.filter((r) => !seen.current?.has(stamp(r))).reverse()
    seen.current = new Set(rows.map(stamp))
    play(fresh)
  }, [rows, play])
  useEffect(() => {
    if (!now) return
    const row = rows.find((r) => r.key === now.queue[0])
    const t = setTimeout(() => setNow((n) => {
      if (!n) return n
      if (row && n.step < row.path.length - 1) return { ...n, step: n.step + 1 }
      const queue = n.queue.slice(1)
      return queue.length ? { queue, step: 0 } : null
    }), now.step === 0 ? STEP_MS / 2 : STEP_MS)
    return () => clearTimeout(t)
  }, [now, rows])
  return { now, playAll: () => play([...rows].reverse()), stop: () => setNow(null) }
}

function Rail({ row, step, picture }: { row: MoveRow; step: number; picture?: CardPicture }) {
  const stops = row.path.slice(0, step + 1).map(stopOf).filter((s): s is number => s !== null)
  const here = stopOf(row.path[step])
  if (here === null) return <span className="opx-now-words">{pathWords(row.path)}</span>
  const a = Math.min(...stops), b = Math.max(...stops)
  return (
    <span className="opx-now-rail" aria-hidden>
      {STOPS.map((s, i) => <i key={s} style={{ left: `${left(i)}%` }} />)}
      <s style={{ left: `${left(a)}%`, width: `${(b - a) * 20}%` }} />
      <span className={`opx-now-tok${here === 4 ? " done" : here === 3 ? " blocked" : ""}`} style={{ left: `${left(here)}%` }}>
        <NowPicture picture={picture} project={row.project} width={200} count={row.cardIds.length > 1 ? row.cardIds.length : undefined} />
      </span>
    </span>
  )
}

export function MoveTrack({ rows, week, tidied, pictures }: { rows: MoveRow[]; week: boolean; tidied: number; pictures: Record<string, CardPicture> }) {
  const { now, playAll, stop } = usePlayback(rows)
  const unnamed = rows.some((r) => !r.by)
  return (
    <section aria-labelledby="now-moved">
      <div className="opx-now-head">
        <h2 id="now-moved">{week ? "Moved this week" : "Just moved"}</h2>
        {rows.length > 0 && <button className="opx-btn" onClick={now ? stop : playAll}>{now ? "Stop" : "Play it back"}</button>}
      </div>
      {rows.length === 0 ? <p className="opx-empty">No card moved this week.</p> : (
        <>
          <div className="opx-now-stops" aria-hidden>{STOPS.map((s) => <span key={s}>{s}</span>)}</div>
          <ol className={`opx-now-track${now ? " playing" : ""}`}>
            {rows.map((r) => {
              const turn = now ? now.queue.indexOf(r.key) : -1
              const step = turn === 0 ? Math.min(now!.step, r.path.length - 1) : turn > 0 ? 0 : r.path.length - 1
              const who = moverLabel(r.by), last = r.cardIds[r.cardIds.length - 1]
              return (
                <li key={r.key} className={turn === 0 ? "on" : undefined}>
                  <Link href={r.cardIds.length > 1 ? `/project/${r.projectId}?tab=tasks` : cardHref({ projectId: r.projectId, cardId: last })}>
                    <span className="opx-now-line"><b>{r.title}</b><small>{shortProject(r.project)}, {ago(r.at)}{who ? `, by ${who}` : ""}</small></span>
                    <span className="sr-only">{pathWords(r.path)}</span>
                    <Rail row={r} step={step} picture={pictures[last]} />
                  </Link>
                </li>
              )
            })}
          </ol>
        </>
      )}
      {(tidied > 0 || unnamed) && (
        <p className="opx-now-fine">
          {tidied > 0 && `${tidied} cards were tidied many at a time and are left out. `}
          {unnamed && "Moves without a name are from before the planner kept who made them."}
        </p>
      )}
    </section>
  )
}
