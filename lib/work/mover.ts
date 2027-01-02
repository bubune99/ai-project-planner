/**
 * Who moved a card. Whoever changes a card's column says the name inside the same UPDATE:
 *
 *   ... WHERE id = ${id} AND set_config('app.mover', ${moverName({ ... })}, true) IS NOT NULL
 *
 * and the database writes it on the move's own row (migration 091). It lasts for that one statement.
 * Pure; checked in now-view.assert.ts.
 */
export const OWNER = "owner"
const MAX = 80

/**
 * The name to keep: the owner for their own signed-in session, otherwise the agent's. An agent that gives no name is
 * taken to be the one holding the card; with nobody holding it, it is "agent".
 */
export function moverName(a: { session?: boolean; agent?: boolean; by?: string | null; holder?: string | null }): string {
  if (a.session && !a.agent) return OWNER
  return (a.by?.trim() || a.holder?.trim() || "agent").slice(0, MAX)
}
