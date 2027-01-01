/*
 * Assertions for lib/inbox.ts. Run: npx -y tsx@4.23.15 lib/inbox.assert.ts
 * (not the pinned tsx 4.21.0 — see CLAUDE.md).
 */
import { questionParts, reviewOnAnswer, questionUseCases, addQuestionUseCases, buildQuestionInput, toInboxItem, resolveAnswer, statusAfterAnswer, cardOfQuestion, MAX_OPTIONS } from "./inbox"

let pass = 0, fail = 0
function eq(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got), w = JSON.stringify(want)
  if (g === w) pass++
  else { fail++; console.error(`FAIL ${name}\n  got:  ${g}\n  want: ${w}`) }
}

// ── buildQuestionInput ──────────────────────────────────────────────
const ok = buildQuestionInput({ question: "  Ship it?  ", options: [" Yes ", "No", "", "yes", "Later"], projectId: "p1" })
eq("valid: ok", ok.ok, true)
if (ok.ok) {
  eq("question trimmed", ok.value.question, "Ship it?")
  eq("options trimmed, blanks dropped, case-insensitive dedupe keeps first", ok.value.input.options, ["Yes", "No", "Later"])
  eq("kind stamped", ok.value.input.kind, "question")
  eq("projectId carried", ok.value.input.projectId, "p1")
  eq("absent context is null", ok.value.input.context, null)
}
eq("no options is allowed (free-text question)", buildQuestionInput({ question: "What name?" }).ok, true)
eq("exactly one option rejected", buildQuestionInput({ question: "Q", options: ["Only"] }).ok, false)
eq("one option after dedupe rejected", buildQuestionInput({ question: "Q", options: ["A", "a"] }).ok, false)
eq("too many options rejected", buildQuestionInput({ question: "Q", options: Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => `o${i}`) }).ok, false)
eq("max options allowed", buildQuestionInput({ question: "Q", options: Array.from({ length: MAX_OPTIONS }, (_, i) => `o${i}`) }).ok, true)
eq("empty question rejected", buildQuestionInput({ question: "   " }).ok, false)
eq("over-long option rejected", buildQuestionInput({ question: "Q", options: ["a", "x".repeat(121)] }).ok, false)
eq("over-long question rejected", buildQuestionInput({ question: "x".repeat(2001) }).ok, false)
eq("non-string options rejected", buildQuestionInput({ question: "Q", options: [1, 2] as unknown as string[] }).ok, false)

// ── toInboxItem ─────────────────────────────────────────────────────
const qRow = {
  id: "j1", title: "Ship it?", unlock_prompt: "Ship it?", created_by: "u1", assigned_to: "claude-code",
  created_at: "2026-10-03T10:00:00Z",
  input: { kind: "question", options: ["Yes", "No"], context: "Staging verified", projectId: "p1", stepId: null },
}
const names = { p1: "Mission Control" }
eq("question row → card", toInboxItem(qRow, names), {
  id: "j1", kind: "question", question: "Ship it?", options: ["Yes", "No"], context: "Staging verified",
  projectId: "p1", projectName: "Mission Control", stepId: null, askedBy: "claude-code", askedAt: "2026-10-03T10:00:00Z",
})
const legacy = { id: "j2", title: "Deploy", unlock_prompt: "Approve the deploy", created_by: "u1", assigned_to: null, created_at: "2026-10-01T00:00:00Z", input: {} }
eq("legacy unlock row → card with no options, prompt as question", toInboxItem(legacy, names), {
  id: "j2", kind: "unlock", question: "Approve the deploy", options: [], context: null,
  projectId: null, projectName: null, stepId: null, askedBy: null, askedAt: "2026-10-01T00:00:00Z",
})
eq("unlock with no prompt falls back to title", toInboxItem({ ...legacy, unlock_prompt: null }, names).question, "Deploy")
eq("unknown project id → null name", toInboxItem({ ...qRow, input: { ...qRow.input, projectId: "zz" } }, names).projectName, null)
eq("input as JSON string is parsed", toInboxItem({ ...qRow, input: JSON.stringify(qRow.input) }, names).options, ["Yes", "No"])
eq("garbage options filtered to strings", toInboxItem({ ...qRow, input: { kind: "question", options: ["A", 3, null, "B"] } }, names).options, ["A", "B"])

// ── resolveAnswer ───────────────────────────────────────────────────
const item = toInboxItem(qRow, names)
eq("option answer", resolveAnswer(item, { option: "Yes" }), { ok: true, answer: { option: "Yes", reply: null, note: "Yes" } })
eq("option + reply", resolveAnswer(item, { option: "No", reply: " not yet " }), { ok: true, answer: { option: "No", reply: "not yet", note: "No — not yet" } })
eq("reply only", resolveAnswer(item, { reply: "Ship Monday" }), { ok: true, answer: { option: null, reply: "Ship Monday", note: "Ship Monday" } })
eq("unknown option rejected", resolveAnswer(item, { option: "Maybe" }).ok, false)
eq("option match is exact (no case folding — the agent branches on it)", resolveAnswer(item, { option: "yes" }).ok, false)
eq("empty answer rejected", resolveAnswer(item, { reply: "   " }).ok, false)
eq("nothing rejected", resolveAnswer(item, {}).ok, false)
eq("option on an option-less item rejected", resolveAnswer(toInboxItem(legacy, names), { option: "Yes" }).ok, false)
eq("over-long reply rejected", resolveAnswer(item, { reply: "x".repeat(4001) }).ok, false)

// ── statusAfterAnswer ───────────────────────────────────────────────
eq("a question is done once answered", statusAfterAnswer("question"), "completed")
eq("a paused job goes back to the queue", statusAfterAnswer("unlock"), "queued")

// ── cardOfQuestion (card f473b5d4) ──────────────────────────────────
eq("the card a question was asked about", cardOfQuestion("s1", null), "s1")
eq("asked about one card, named by another card's blocker: the one it was asked about", cardOfQuestion("s1", "s2"), "s1")
eq("asked about no card, but a blocked card names it as what it waits on", cardOfQuestion(null, "s2"), "s2")
eq("a question with no card has none", cardOfQuestion(null, null), null)
eq("an empty id is no card", cardOfQuestion("  ", undefined), null)

// A question about a use case keeps its id (owner, 2026-11-25, question 537b3283): its gaps are his while it is open.
{
  const r = buildQuestionInput({ question: "Pay one test balance?", options: ["Yes", "No"], useCase: " lead-pay " })
  eq("useCase kept, trimmed", r.ok && r.value.input.useCase, "lead-pay")
  const none = buildQuestionInput({ question: "Q?", useCase: "  " })
  eq("a blank useCase is left out", none.ok && "useCase" in none.value.input, false)
}

// One question can hold up several use cases (owner, 2026-11-25).
eq("useCase and useCases together, no repeats", questionUseCases({ useCase: "a", useCases: ["b", "a", " c ", 3, ""] }), ["a", "b", "c"])
eq("nothing named", questionUseCases({ kind: "question" }), [])
eq("not an object", questionUseCases(null), [])
eq("naming more keeps the earlier ones", addQuestionUseCases({ useCase: "a", useCases: ["b"] }, ["c", "b"]), ["a", "b", "c"])

// ── a review question: an inbox yes marks the use cases it names reviewed (card 7d414c29) ──
{
  const r = buildQuestionInput({ question: "Are these two use cases right?", options: ["Yes, they're right", "Not yet"], projectId: "p1", useCase: "u1", useCases: ["u2", "u1"], reviewYes: "Yes, they're right" })
  eq("review question keeps its use cases and its yes", r.ok && { useCases: questionUseCases(r.value.input), reviewYes: r.value.input.reviewYes }, { useCases: ["u1", "u2"], reviewYes: "Yes, they're right" })
  const bad = buildQuestionInput({ question: "Right?", options: ["Yes", "No"], projectId: "p1", useCase: "u1", reviewYes: "Sure" })
  eq("reviewYes must be one of the options", bad.ok ? null : bad.error, 'reviewYes must be one of the options, word for word')
  const none = buildQuestionInput({ question: "Right?", options: ["Yes", "No"], projectId: "p1", reviewYes: "Yes" })
  eq("reviewYes needs a use case", none.ok ? null : none.error, "a review question names the use cases it asks about (useCase or useCases)")
  const input = r.ok ? r.value.input : {}
  eq("the yes marks every named use case", reviewOnAnswer(input, "Yes, they're right"), ["u1", "u2"])
  eq("any other answer marks nothing", reviewOnAnswer(input, "Not yet"), [])
  eq("a written reply marks nothing", reviewOnAnswer(input, null), [])
  eq("a question that is not a review marks nothing", reviewOnAnswer({ kind: "question", options: ["Yes", "No"], useCase: "u1" }, "Yes"), [])
}

// A waiting question in a list carries its choices and its background.
eq("a question's parts", questionParts({ input: { kind: "question", options: ["Yes", "No"], context: "Found two", projectId: "p1" } }), { options: ["Yes", "No"], context: "Found two", project_id: "p1" })
eq("stored as text", questionParts({ input: '{"kind":"question","options":["A","B"]}' }), { options: ["A", "B"] })
eq("a paused job has none", questionParts({ input: { anything: 1 } }), {})
eq("no input at all", questionParts({}), {})

console.log(`${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
