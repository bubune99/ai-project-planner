/* Run: npx -y tsx@4.23.15 lib/upkeep/lessons.assert.ts */
import { readFileSync } from "node:fs"
import { countByProject, isLesson, readLesson, sortingProblem, type Sorting } from "./lessons"

let pass = 0, fail = 0
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++
  else { fail++; console.log(`FAIL ${what}\n  expected ${JSON.stringify(b)}\n  actual   ${JSON.stringify(a)}`) }
}

eq(isLesson("Intake: a thing"), true, "a lesson is known by its title")
eq(isLesson("Work (BYB): Intake: form"), false, "a card sent from the board is not a lesson, whatever its name holds")
eq(isLesson(null), false, "no title is not a lesson")

// The text exactly as far-gates lib-intake.mjs note() writes it.
const text = [
  "**What was missing or learned:** Two screens count the same thing",
  "**Why it was expected, or how it was seen:** The phone list said 3, the desktop list 4",
  "**Raised at:** a ship (byb at 282789e0)",
  "**Belongs to:** List",
  "**The working agent's guess at what it is:** rule (rule: holds everywhere; question: ask it of every thing of this kind).",
  "For the sorting agent: remove it if it repeats an existing statement.",
].join("\n")
eq(readLesson("Intake: Two screens", text), {
  what: "Two screens count the same thing", why: "The phone list said 3, the desktop list 4", raisedAt: "a ship (byb at 282789e0)", belongs: "List", guess: "rule",
}, "every part is read back")
eq(readLesson("Intake: x", text.replace("rule (rule:", "not said (rule:")).guess, null, "a guess that was not said is none, not a word from it")
eq(readLesson("Intake: Only a title", null), { what: "Only a title", why: null, raisedAt: null, belongs: null, guess: null }, "no text: the title is the lesson")
eq(readLesson("Intake: x", "Written by hand").what, "Written by hand", "text in another shape is kept whole")

const s = (o: Partial<Sorting>): Sorting => ({ lessonIds: ["a"], verdict: "rule", filedAs: "One figure, one rule", note: "Seen in nine screens", ...o })
eq(sortingProblem(s({})), "", "a full sorting passes")
eq(sortingProblem(s({ lessonIds: [] })) !== "", true, "no lesson named")
eq(sortingProblem(s({ lessonIds: ["a", "a"] })) !== "", true, "a lesson named twice")
eq(sortingProblem(s({ filedAs: " " })).includes("filedAs"), true, "a rule filed nowhere is refused")
eq(sortingProblem(s({ verdict: "repeat", filedAs: undefined })).includes("repeats"), true, "a repeat says what it repeats")
eq(sortingProblem(s({ verdict: "nothing", filedAs: undefined })), "", "nothing needs no place")
eq(sortingProblem(s({ verdict: "nothing", filedAs: undefined, note: "no" })) !== "", true, "nothing still needs a reason")

eq(countByProject([{ project: "B" }, { project: "A" }, { project: "B" }, { project: null }]),
  [{ project: "B", count: 2 }, { project: "A", count: 1 }, { project: "No project", count: 1 }], "counted per project, most first")

// The pending list puts lessons after work, or they crowd out cards the owner sent (the plugin reads the first 30).
const tools = readFileSync(new URL("../mcp/planner-tools.ts", import.meta.url), "utf8")
const listing = tools.slice(tools.indexOf('"list_agent_jobs"'), tools.indexOf('"create_agent_job"'))
eq(/ORDER BY \(j\.status = 'pending' AND j\.title LIKE 'Intake:%'\), j\.created_at DESC/.test(listing), true, "list_agent_jobs puts waiting lessons last")

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
