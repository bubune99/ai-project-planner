/**
 * The one picture that stands for each step of a flow: the newest screenshot that passed, else the newest mock-up, else a
 * wireframe, else whatever is newest. Rows come newest first within a step. Pure; checked by best-frames.assert.ts.
 */
export interface FrameLike { id: string; step: string; kind: string; passed: boolean | null }

const rank = (f: FrameLike) => (f.kind === "screenshot" && f.passed ? 3 : f.kind === "mockup" ? 2 : f.kind === "wireframe" ? 1 : 0)

export function bestFrames<T extends FrameLike>(rows: readonly T[]): Map<string, T> {
  const best = new Map<string, T>()
  for (const f of rows) { const cur = best.get(f.step); if (!cur || rank(f) > rank(cur)) best.set(f.step, f) }
  return best
}
