"use client"

/** Being worked on: the newest one large, the others under it, then cards somebody wrote on, then the quiet ones. */
import Link from "next/link"
import { ago, fmtDate } from "@/components/project/opx/shared"
import type { CardPicture } from "@/lib/work/now-pictures"
import { columnLabel, lastSign, shortProject, type ActiveCard } from "@/lib/work/now-view"
import { NowPicture } from "./NowPicture"

export const cardHref = (c: { projectId: string; cardId: string }) => `/project/${c.projectId}?step=${c.cardId}`
const when = (c: ActiveCard) => ago(new Date(lastSign(c)).toISOString())

function State({ card }: { card: ActiveCard }) {
  return card.column === "in-progress"
    ? <span className="opx-now-state go">{shortProject(card.project)}: in progress{card.heldBy ? `, with ${card.heldBy}` : ""}, {when(card)}</span>
    : <span className="opx-now-state">{shortProject(card.project)}: note added {ago(card.note?.at)}, card in {columnLabel(card.column)}</span>
}

export function Working({ live, noted, quiet, pictures }: { live: ActiveCard[]; noted: ActiveCard[]; quiet: ActiveCard[]; pictures: Record<string, CardPicture> }) {
  const [lead, ...rest] = [...live, ...noted]
  const p = lead && pictures[lead.cardId]
  return (
    <section aria-labelledby="now-working">
      <h2 id="now-working">Being worked on</h2>
      {!lead && <p className="opx-empty">No card is in progress, and nobody wrote on one in the last day.</p>}
      {lead && (
        <Link href={cardHref(lead)} className="opx-now-lead">
          <NowPicture picture={p} project={lead.project} width={900} />
          {p && <small>{p.own ? "Picture of this change" : `Newest picture of ${shortProject(lead.project)}, ${fmtDate(p.at)}`}</small>}
          <b>{lead.title}</b>
          <State card={lead} />
          {lead.note?.text && <span className="opx-now-note">{lead.note.text}</span>}
        </Link>
      )}
      {rest.length > 0 && (
        <ul className="opx-now-also">
          {rest.map((c) => (
            <li key={c.cardId}><Link href={cardHref(c)}><NowPicture picture={pictures[c.cardId]} project={c.project} width={300} /><span><b>{c.title}</b><State card={c} /></span></Link></li>
          ))}
        </ul>
      )}
      {quiet.length > 0 && (
        <details className="opx-now-quiet">
          <summary>{quiet.length} more marked in progress, with nothing new for a day or longer</summary>
          <ul>{quiet.map((c) => <li key={c.cardId}><Link href={cardHref(c)}>{c.title}<small>{shortProject(c.project)}, last sign {when(c)}</small></Link></li>)}</ul>
        </details>
      )}
    </section>
  )
}
