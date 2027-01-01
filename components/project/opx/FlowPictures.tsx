"use client"

/** The pictures kept with a flow document, one per step in order, above its text. Agents saved them; nothing showed them. */
import { Failed, Loading, ago, useJson } from "./shared"

interface Step { id: string; title: string; picture: { url: string; kind: string; caption: string | null; env: string | null; at: string } | null }

export function FlowPictures({ documentId }: { documentId: string }) {
  const { data, loading, error, reload } = useJson<{ steps: Step[] }>(`/api/documents/${documentId}/frames`)
  if (loading && !data) return <Loading what="the flow's pictures" />
  if (error && !data) return <Failed what="the flow's pictures" error={error} retry={reload} />
  if (!data?.steps.length) return null
  const have = data.steps.filter((s) => s.picture).length
  return (
    <section aria-label="Pictures of each step" data-testid="flow-pictures">
      <p className="opx-muted" style={{ margin: "0 0 8px" }}>{have} of {data.steps.length} steps have a picture.</p>
      <ol className="opx-fp">
        {data.steps.map((s) => (
          <li key={s.id}>
            {s.picture
              ? <a className="opx-fp-pic" href={s.picture.url} target="_blank" rel="noreferrer" aria-label={`Open the picture of step ${s.id} at full size`}><img src={s.picture.url} alt={s.picture.caption || s.title} loading="lazy" /></a>
              : <span className="opx-fp-pic">No picture yet</span>}
            <b>{s.id} · {s.title}</b>
            {s.picture && <span className="opx-muted">{s.picture.kind === "screenshot" ? "Screenshot" : "Mock-up"} · {ago(s.picture.at)}</span>}
            {s.picture?.caption && <span>{s.picture.caption}</span>}
          </li>
        ))}
      </ol>
    </section>
  )
}
