"use client"

import { useEffect } from "react"
import Link from "next/link"
import { Failed, useJson, Wait, WaitRows } from "@/components/project/opx/shared"
import { useInboxCount } from "@/lib/inbox/live"
import type { CardPicture } from "@/lib/work/now-pictures"
import { finishedIn, headline, type ActiveCard, type MoveRow } from "@/lib/work/now-view"
import { MoveTrack } from "./MoveTrack"
import { Working } from "./Working"

interface Now { at: string; week: boolean; live: ActiveCard[]; quiet: ActiveCard[]; noted: ActiveCard[]; rows: MoveRow[]; paused: number; tidied: number; pictures: Record<string, CardPicture> }
const EVERY_MS = 30_000

/** The Now page. Looks again every half minute while it is on screen, and at once when it comes back. */
export function NowView() {
  const { data, error, reload } = useJson<{ data: Now }>("/api/now")
  const waiting = useInboxCount()
  useEffect(() => {
    const look = () => { if (document.visibilityState === "visible") reload() }
    const t = setInterval(look, EVERY_MS)
    document.addEventListener("visibilitychange", look)
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", look) }
  }, [reload])
  const n = data?.data
  if (!n) return error ? <Failed what="what is being worked on" error={error} retry={reload} /> : <div className="opx-now"><h1><Wait w="min(22ch, 90%)" /></h1><WaitRows n={5} h={72} /></div>
  return (
    <div className="opx-now">
      <h1>
        {headline({ live: n.live.length, finished: finishedIn(n.rows), week: n.week })}
        {waiting > 0 && <> <Link href="/inbox">{waiting === 1 ? "1 question waits" : `${waiting} questions wait`} on you.</Link></>}
      </h1>
      <p className="opx-now-fine" role="status">
        {error ? `Couldn't look again: ${error}. This is from ` : "Looks again every half minute. Read at "}
        {new Date(n.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.
      </p>
      <div className="opx-now-two">
        <Working live={n.live} noted={n.noted} quiet={n.quiet} pictures={n.pictures} />
        <MoveTrack rows={n.rows} week={n.week} tidied={n.tidied} paused={n.paused} pictures={n.pictures} />
      </div>
    </div>
  )
}
