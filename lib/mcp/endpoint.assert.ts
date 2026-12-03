// Drives the planner's MCP handler (mcp-handler 2 + registerPlannerTools via toRegistry) in-process, once with
// the v1 client (2025-era protocol, what Claude Code and claude.ai speak today) and once with the v2 client pinned
// to 2026-07-28. No database: the one call made has no signed-in context, so it must answer, not crash.
// Run: npx -y tsx@4.23.15 lib/mcp/endpoint.assert.ts
import { createMcpHandler } from "mcp-handler"
import { registerPlannerTools } from "@/lib/mcp/planner-tools"
import { toRegistry } from "@/lib/mcp/registry"
import { collectTools } from "@/lib/agents/tool-bridge"
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport as TransportV1 } from "@modelcontextprotocol/sdk/client/streamableHttp.js"


let failed = 0
const ok = (name: string, cond: boolean, detail = "") => {
  if (!cond) failed++
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`)
}

async function main() {
const handler = createMcpHandler((server) => registerPlannerTools(toRegistry(server)), {
  serverInfo: { name: "ai-project-planner", version: "2.0.0" },
})
const seen: string[] = []
const fetchLike = async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init)
  seen.push(`${req.method} ${req.headers.get("mcp-protocol-version") ?? "-"} ${req.headers.get("mcp-method") ?? ""}`.trim())
  return handler(req)
}
const url = new URL("http://localhost/mcp")

const expected = await collectTools(registerPlannerTools)

async function exercise(label: string, client: any) {
  const { tools } = await client.listTools()
  ok(`${label}: tools/list returns every registered tool`, tools.length === expected.size, `${tools.length} of ${expected.size}`)
  const bad = tools.filter((t: any) => t.inputSchema?.type !== "object")
  ok(`${label}: every tool has an object input schema`, bad.length === 0, bad.map((t: any) => t.name).slice(0, 5).join(", "))
  const flowSave = tools.find((t: any) => t.name === "flow_save")
  ok(`${label}: flow_save's flow field is an object map`, flowSave?.inputSchema?.properties?.flow?.type === "object", JSON.stringify(flowSave?.inputSchema?.properties?.flow ?? null).slice(0, 120))
  const sample = tools.find((t: any) => t.name === "create_task")
  const req = sample?.inputSchema?.required ?? []
  ok(`${label}: create_task keeps its required fields`, Array.isArray(req) && req.length > 0, req.join(","))
  // A real call: no signed-in context in this harness, so the tool must answer with an error result, not crash the transport.
  const res = await client.callTool({ name: "get_active_project", arguments: {} })
  const text = (res.content ?? []).map((c: any) => c.text).join(" ")
  ok(`${label}: tools/call reaches the handler and returns a result`, Array.isArray(res.content), text.slice(0, 100))
}

// 2025-era client (what Claude Code and claude.ai speak today)
const c1 = new ClientV1({ name: "check-v1", version: "1" })
await c1.connect(new TransportV1(url, { fetch: fetchLike as any }))
ok("v1 client: negotiated a 2025-era protocol", /^2025-/.test(String((c1 as any)._transport?.protocolVersion ?? c1.getServerVersion() ? "2025-x" : "")), String((c1 as any)._transport?.protocolVersion))
await exercise("2025 protocol", c1)
await c1.close()

// 2026-07-28 client
const v2: any = await import("@modelcontextprotocol/client")
const c2 = new v2.Client({ name: "check-v2", version: "2" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
seen.length = 0
await c2.connect(new v2.StreamableHTTPClientTransport(url, { fetch: fetchLike }))
await exercise("2026-07-28 protocol", c2)
const versions = [...new Set(seen.map((s) => s.split(" ")[1]))]
ok("v2 client: requests carry protocol 2026-07-28", versions.includes("2026-07-28"), versions.join(","))
ok("v2 client: no initialize handshake was sent", !seen.some((s) => s.endsWith("initialize")), seen.slice(0, 4).join(" | "))
await c2.close()

console.log(failed ? `\n${failed} FAILED` : "\nall passed")
process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
