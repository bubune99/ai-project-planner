"use client"

import { useState } from "react"
import type { CardPicture } from "@/lib/work/now-pictures"

const initials = (name: string) => name.split(/[\s&(]+/).filter((w) => /^[a-z]/i.test(w)).map((w) => w[0].toUpperCase()).join("").slice(0, 3)

/** The picture that carries a card, or the project's initials when the planner has none. Decoration: the words beside it say it all. */
export function NowPicture({ picture, project, width, count }: { picture?: CardPicture; project: string; width: number; count?: number }) {
  const [failed, setFailed] = useState<string | null>(null)
  const show = picture && failed !== picture.id
  return (
    <span className="opx-now-pic" aria-hidden>
      {show
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={`/api/now/picture?source=${picture.source}&id=${picture.id}&w=${width}`} alt="" loading="lazy" onError={() => setFailed(picture.id)} />
        : !count && <em>{initials(project)}</em>}
      {!!count && <b>{count}</b>}
    </span>
  )
}
