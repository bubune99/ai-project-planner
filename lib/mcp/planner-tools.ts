/**
 * The planner's tool set — every MCP tool, defined once.
 *
 * Moved out of app/mcp/route.ts (2026-10-03) so more than one surface can
 * register the same tools: the MCP endpoint (external agents, API-key auth)
 * and the in-app agents (lib/agents/tool-bridge.ts, session auth). Each tool
 * reads the caller from the AsyncLocalStorage context in
 * lib/auth/mcp-context.ts, so whoever runs a tool decides who the user is by
 * wrapping the call in runWithMcpContext().
 *
 * Pure move: the tool bodies are unchanged from the route.
 */

import { plainToolError, cardIdPrefix } from "@/lib/mcp/plain-errors"
import { startingColumn } from "@/lib/tasks/column"
import { registerCatchupTools } from "./catchup-tools"
import { registerUiTools } from "./ui-tools"
import { registerFlowTools } from "./flow-tools"
import { registerGateTools } from "./gate-tools"
import { registerPictureTools } from "./picture-tools"
import { registerMoveTools } from "./move-tools"
import { registerDirectionTools } from "./direction-tools"
import { registerQueueTools } from "./queue-tools"
import { cardReferences, registerCardRefTools } from "./card-ref-tools"
import { registerBlockerTools } from "./blocker-tools"
import { registerUpkeepTools } from "./upkeep-tools"
import { registerWorkChannelTools } from "./work-channel-tools"
import type { ToolRegistry } from "@/lib/mcp/registry"
import { z } from "zod"
import { sql } from "@/lib/db/client"
import { resolveStepId } from "@/lib/mcp/resolve-step-id"
import { resetLimits } from "@/lib/rate-limit"
import { getAiLimitStatus } from "@/lib/ai/usage-store"
import { isPlatformAdmin } from "@/lib/auth/platform-admin"
import { decodeTitleEntities, decodeMarkdownAmpEntities } from "@/lib/text/decode-entities"
import { lookupTitles, withTitles } from "./entity-titles"
import { stampEnvelope } from "./envelope-stamp"
import {
  fetchEntityEnvelope,
  AUDITABLE_ENVELOPE_TABLES,
  isAuditableEnvelopeTable,
} from "@/lib/mcp/entity-envelope"
import {
  createWorker,
  listWorkers,
  getWorker,
  updateWorkerStatus,
  claimJob,
  transitionJobToUnlock,
  resolveUnlock,
  listAwaitingUnlocks,
  createSource,
  listSourcesForStep,
  listSourcesForJob,
} from "@/lib/db/backbone"
import { addQuestionUseCases, buildQuestionInput, questionParts } from "@/lib/inbox"
import { notifyOwner } from "@/lib/notify/owner"
import { holdCardForQuestion } from "@/lib/work/question-hold"
import { moverName } from "@/lib/work/mover"
import { visibleStepPredicate } from "@/lib/db/agent-task-access"
import {
  validateMcpApiKey,
  runWithMcpContext,
  getMcpUserId,
  getMcpContext,
  verifyMcpProjectOwnership,
  verifyMcpProjectAccess,
  getMcpContextOrNull,
  requireMcpProjectWriteAccess,
  mcpWriteBindingError,
  verifyMcpDocumentOwnership,
  requireMcpScope,
  getActiveProjectId,
  setActiveProject,
  findProjectByGitRemote,
  findProjectByWorkspacePath,
  updateProjectWorkspace,
  type McpContext,
  type ProjectAccessResult,
} from "@/lib/auth/mcp-context"

// ==========================================
// Token Optimization Utilities
// ==========================================

/**
 * Compact JSON response - removes whitespace for ~30-40% token savings
 */
function compactJson(data: unknown): string {
  return JSON.stringify(data)
}

/**
 * Truncate string to max length with ellipsis
 */
function truncate(str: string | null | undefined, maxLength: number): string | null {
  if (!str) return null
  if (str.length <= maxLength) return str
  return str.substring(0, maxLength - 3) + "..."
}

/**
 * Pick only specified fields from an object
 */
function pickFields<T extends Record<string, unknown>>(
  obj: T,
  fields: string[]
): Partial<T> {
  const result: Partial<T> = {}
  for (const field of fields) {
    if (field in obj) {
      result[field as keyof T] = obj[field as keyof T]
    }
  }
  return result
}

/**
 * Create brief summary of a project
 */
function projectBrief(p: Record<string, unknown>) {
  return {
    id: p.id,
    name: p.name,
    phase: p.current_phase,
    status: p.status,
  }
}

/**
 * Create brief summary of a task/step
 */
function taskBrief(t: Record<string, unknown>) {
  return {
    id: t.id,
    title: truncate(t.title as string, 60),
    status: t.status,
    agent: t.assigned_agent,
  }
}

/**
 * Create brief summary of a document
 */
function docBrief(d: Record<string, unknown>) {
  return {
    id: d.id,
    title: truncate(d.title as string, 50),
    type: d.type || (d.blob_key ? "file" : "page"),
  }
}

/**
 * Standard MCP response wrapper - always compact
 */
function mcpResponse(data: unknown) {
  return {
    content: [{ type: "text" as const, text: compactJson(data) }],
  }
}

/**
 * Standard MCP error response
 */
/**
 * Every tool failure goes through here, so this is the one place that decides
 * how failures look on the wire. `isError: true` is the MCP protocol flag for
 * a tool-level failure. Without it, clients that branch on the flag (rather
 * than parsing the text) saw every planner error as a successful call.
 */
function mcpError(message: string) {
  return {
    content: [{ type: "text" as const, text: compactJson({ error: plainToolError(message) }) }],
    isError: true,
  }
}

// Default pagination limits
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

/**
 * Resolve projectId with fallback to active project
 * Returns [resolvedId, error] tuple
 */
function resolveProjectId(projectId: string | undefined): [string | null, string | null] {
  const resolvedId = projectId ?? getActiveProjectId()
  if (!resolvedId) {
    return [null, "No project specified. Use set_active_project first or pass projectId."]
  }
  return [resolvedId, null]
}


/**
 * Role gate for project-linked writes that were not already behind
 * requireMcpProjectWriteAccess. Only owner, admin and editor may write; a
 * viewer, an unknown role or a failed lookup (verifyMcpProjectAccess reports
 * hasAccess: false on error) is refused. Unlike requireMcpProjectWriteAccess it
 * ignores the in-app run's project binding, so these tools keep their
 * behavior for owners. Returns the error message, or null when allowed.
 */
async function projectWriteRoleError(projectId: string): Promise<string | null> {
  const access = await verifyMcpProjectAccess(projectId)
  if (!access.hasAccess) return "Project not found or access denied"
  if (access.role !== "owner" && access.role !== "admin" && access.role !== "editor") {
    return "You have read-only access to this project."
  }
  return null
}

/**
 * Same gate for a row the caller already owns whose project is read from the
 * row (a todo, decision or work order). The row is the caller's own data, so
 * only an explicit viewer role blocks it; losing access to the project
 * altogether does not lock people out of their own todo.
 */
async function rowProjectWriteError(projectId: unknown): Promise<string | null> {
  if (typeof projectId !== "string" || !projectId) return null
  const access = await verifyMcpProjectAccess(projectId)
  if (access.hasAccess && access.role === "viewer") return "You have read-only access to this project."
  return null
}

/**
 * A step a write refers to must belong to the project the write is for, and
 * the caller must be allowed to write there. verifyMcpStepAccess is an
 * any-collaborator read check and never authorizes a write: a viewer of one
 * project, or a step from another project, is refused. Returns the error, or null.
 */
async function stepWriteError(stepId: string, projectId: string | undefined): Promise<string | null> {
  const [step] = await sql`SELECT project_id FROM project_steps WHERE id = ${stepId}`
  if (!step) return "Step not found or access denied"
  const stepProject = step.project_id as string
  if (projectId && stepProject !== projectId) return "Step not found or access denied"
  return projectWriteRoleError(stepProject)
}

export async function registerPlannerTools(server: ToolRegistry): Promise<void> {
    // ==========================================
    // Tool: planner_agent_guide — START HERE
    // The agent workflow contract. Call once at session start.
    // ==========================================
    server.tool(
      "planner_agent_guide",
      "START HERE. Returns the full agent workflow contract: when to call which tools, the check-in loop semantics, how to handle blockers/failures, and the closed feedback loop. Call this once at session start to understand how to interact with the planner correctly.",
      {
        focus: z
          .enum(["all", "execution", "library", "reflection", "envelope"])
          .optional()
          .describe("Limit guide to a specific dimension. Default 'all'."),
      },
      async ({ focus }) => {
        const f = focus ?? "all"
        const guide: Record<string, unknown> = {
          summary:
            "AI Project Planner — agent workflow contract. The planner is the orchestration substrate for AI-assisted dev: it knows what to build, in what order, with what skills, and tracks outcomes back. Always check in.",
          contract_principles: [
            "Every entity has a 5W+H envelope (documentation_5wh), derived by the tool on create. Tools do not take documentation_5wh as a field (a call naming a field its tool does not take is refused): give the why in rationale where a tool has it, otherwise in the description.",
            "Every write operation MUST come with a rationale (the WHY dimension). API auto-fills with a 'Created via X' sentinel in legacy mode, but you should provide explicit rationale.",
            "Work happens in work_orders → work_order_steps. Steps are claimed by agents; agents check in on every event (progress, blocker, completion).",
            "On failure: ALWAYS call record_attempt to capture lessons_learned. The next agent will see it via prior_art lookup automatically.",
            "After work: ALWAYS call record_spec_outcome to score the template/skill used. This is how the library learns.",
            "Cross-link entities via entity_link to make the knowledge graph richer. The /graph UI visualizes these.",
          ],
        }

        if (f === "all" || f === "execution") {
          guide.execution_workflow = {
            phase_1_orient: [
              "1. Call get_active_project (or set_active_project) to scope your session.",
              "2. Call planner_agent_guide for this contract (already done if you're reading this).",
              "3. Call list_projects / list_ideas / library_search to discover what's relevant.",
            ],
            phase_2_compose: [
              "1. Call library_search to find existing templates that match the work needed.",
              "2. If a template fits: call compose_work_order with sourceTemplateId. Otherwise: call compose_work_order with ad_hoc_steps[].",
              "3. The response includes max_parallelism — if > 1, multiple agents can claim parallel steps simultaneously.",
            ],
            phase_3_execute: [
              "1. Call work_order_claim_step to claim a 'ready' step. Response includes full instructions (the JIT delivery).",
              "2. While working: call work_order_check_in('progress', message) at meaningful milestones.",
              "3. On encountering a blocker: work_order_check_in('blocker', message, payload). Response.prior_art[] returns matching attempted_solutions — READ IT before deciding next move.",
              "4. On completion: work_order_check_in('completion', outcome_summary, outcome_artifacts). This auto-promotes newly-ready downstream steps.",
              "5. On failure that you cannot resolve: work_order_check_in('failure', message). Then ALSO call record_attempt with what you tried and what was learned.",
              "6. On release (you cannot continue but step isn't failed): work_order_check_in('release', reason).",
            ],
            phase_4_reflect: [
              "1. Call record_spec_outcome for every template/skill applied — success or failure.",
              "2. If you discovered useful cross-links: entity_link({from_entity_type, from_entity_id, to_entity_type, to_entity_id, relation_type}).",
              "3. If the work resolved feedback: entity_link with relation_type='addresses' between work_order and feedback. The promotion flow auto-closes feedback on mark-implemented.",
            ],
            phase_5_complete: [
              "When all steps in a work_order finish, the runtime auto-flips work_order.status='completed'.",
              "You can explicitly POST /api/work-orders/{id}/mark-implemented to also: bump source template counters, auto-close addressed feedback, stamp implementation timestamp on source idea.",
            ],
          }
        }

        if (f === "all" || f === "library") {
          guide.library_workflow = {
            consume: [
              "library_search → discover what exists",
              "library_get → full details of a skill/template/protocol with envelope",
              "find_related → 2-hop neighborhood of cross-links",
              "find_attempts → prior failures relevant to your context",
            ],
            contribute: [
              "library_create_skill — atomic capability (a small how-to)",
              "library_create_template — composed multi-step feature blueprint",
              "library_create_protocol — enforcement rule fired at a trigger_event",
              "All three require rationale + auto-derive remaining envelope fields",
            ],
            promotion: [
              "POST /api/ideas/{id}/promote-to-template — promote a refined idea to a feature_template (carries over facets)",
              "POST /api/feature-templates/{id}/promote-to-work-order — composes the template into an executable work order",
            ],
          }
        }

        if (f === "all" || f === "reflection") {
          guide.reflection_workflow = {
            score_outcomes: "record_spec_outcome bumps usage_count / success_count / failure_count on the source spec. View aggregated outcomes via score_template / score_prompt.",
            capture_failure: "record_attempt — entity_type + entity_id + approach + outcome + lessons_learned. This is what makes the next agent smarter via prior_art lookup.",
            audit_envelope_quality: "audit_5wh — returns coverage summary; flags entities lacking explicit rationale.",
            fire_prompts: "record_prompt_fire when you used a specific prompt and it helped/hurt — feeds prompt_outcomes view.",
          }
        }

        if (f === "all" || f === "envelope") {
          guide.envelope_contract = {
            shape: "5W+H — who/what/when/where/why/how, with starred mandatory fields auto-derived from request context (user_id, project_id, created_at) and request body (title, type, summary, rationale).",
            mandatory_fields: [
              "who.user_id (auto from API key)",
              "what.title", "what.type", "what.summary",
              "when.created_at (auto from now())",
              "where.project_id (auto from project scope or optional for user-scoped entities)",
              "why.rationale (YOU MUST provide this on creates — legacy mode auto-stamps a derived value; strict mode 422s)",
            ],
            optional_high_value: [
              "why.relates_to[] — typed cross-links inline",
              "where.parent_entity — when this entity is a child of another",
              "where.external_refs[] — github/vercel/stripe links",
              "how.references[] — docs, examples, prior prompts",
              "how.success_criteria[] — what 'done' looks like",
            ],
            get_audit: "Call get_5wh({entity_type, entity_id}) to inspect any entity's envelope + completeness score.",
          }
        }

        if (f === "all") {
          guide.quick_reference = {
            session_start: ["planner_agent_guide", "get_active_project", "library_search"],
            executing: ["work_order_claim_step", "work_order_check_in"],
            on_blocker: ["work_order_check_in('blocker') → read prior_art[]", "find_attempts"],
            on_failure: ["work_order_check_in('failure')", "record_attempt"],
            on_completion: ["work_order_check_in('completion')", "record_spec_outcome"],
            discovery: ["library_search", "find_related", "get_knowledge_graph"],
            ad_hoc_creation: ["library_create_*", "entity_link", "compose_work_order"],
          }
          guide.tool_count = 80
          guide.platform_alias = "v0-ai-project-planner-eight.vercel.app"
        }

        return mcpResponse(guide)
      }
    )

    // ==========================================
    // Tool: Get project context
    // ==========================================
    server.tool(
      "get_project_context",
      "Get context for a project. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        brief: z.boolean().optional().describe("Return minimal fields only"),
        fields: z.array(z.string()).optional().describe("Specific fields to return (e.g., ['name', 'phase'])"),
      },
      async ({ projectId, brief, fields }) => {
        try {
          const userId = getMcpUserId()
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const access = await verifyMcpProjectAccess(resolvedId)
          if (!access.hasAccess) return mcpError("Project not found or access denied")

          const [project] = await sql`
            SELECT p.id, p.name, p.description, p.current_phase, p.status,
                   p.project_type, p.tags,
                   bc.vision, bc.target_market, bc.primary_use_case
            FROM projects p
            LEFT JOIN business_context bc ON p.id = bc.project_id
            WHERE p.id = ${resolvedId}
          `

          if (!project) return mcpError("Project not found")

          // Build response based on mode
          let result: Record<string, unknown>
          if (brief) {
            result = projectBrief(project)
          } else if (fields && fields.length > 0) {
            result = pickFields(project, fields)
          } else {
            result = {
              id: project.id,
              name: project.name,
              description: truncate(project.description as string, 200),
              phase: project.current_phase,
              status: project.status,
              project_type: project.project_type,
              tags: project.tags ?? [],
              vision: truncate(project.vision as string, 150),
              target_market: truncate(project.target_market as string, 100),
              use_case: truncate(project.primary_use_case as string, 100),
            }
          }

          return mcpResponse({
            project: result,
            access: { role: access.role, canWrite: access.canWrite }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create a new project
    // ==========================================
    server.tool(
      "create_project",
      "Create a new project with initial details",
      {
        name: z.string().describe("Project name"),
        description: z.string().describe("Project description"),
        projectType: z.enum(["product","client-software","client-physical","client-service","internal","research"]).optional().describe("Project type: product (own software), client-software, client-physical, client-service, internal, research"),
        tags: z.array(z.string()).optional().describe("Classification tags e.g. ['shopify','nextjs','ai']"),
        vision: z.string().optional().describe("Project vision/goal"),
        targetMarket: z.string().optional().describe("Target market"),
        primaryUseCase: z.string().optional().describe("Primary use case"),
      },
      async ({ name, description, projectType, tags, vision, targetMarket, primaryUseCase }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const [project] = await sql`
            INSERT INTO projects (name, description, status, priority, current_phase, user_id, project_type, tags)
            VALUES (${name}, ${description}, 'planning', 'medium', 'ideation', ${userId}, ${projectType || "product"}, ${tags || []})
            RETURNING id, name, status, current_phase, project_type, tags
          `

          if (vision || targetMarket || primaryUseCase) {
            await sql`
              INSERT INTO business_context (project_id, vision, target_market, primary_use_case, revenue_model, competitive_advantage)
              VALUES (${project.id}, ${vision || "TBD"}, ${targetMarket || "TBD"}, ${primaryUseCase || "TBD"}, 'TBD', 'TBD')
            `
          }

          await sql`
            INSERT INTO project_phases (project_id, phase_name, status, description)
            VALUES (${project.id}, 'ideation', 'active', 'Initial phase')
          `

          // Return minimal response - just ID and confirmation
          return mcpResponse({
            created: true,
            id: project.id,
            name: project.name,
            phase: project.current_phase
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List all projects (owned + shared)
    // ==========================================
    server.tool(
      "list_projects",
      "List your projects (owned and shared). Use brief=true for minimal response. Use includeShared=false for owned only.",
      {
        brief: z.boolean().optional().describe("Return only id, name, phase, status (saves ~70% tokens)"),
        includeShared: z.boolean().optional().describe("Include projects shared with you (default: true)"),
        limit: z.number().optional().describe(`Max results (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
        offset: z.number().optional().describe("Skip N results for pagination"),
      },
      async ({ brief, includeShared = true, limit, offset }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)
          const actualOffset = offset || 0

          // Query includes both owned and shared projects
          const projects = includeShared
            ? await sql`
                SELECT DISTINCT p.id, p.name, p.description, p.current_phase, p.status, p.created_at,
                       p.project_type, p.tags,
                       CASE WHEN p.user_id = ${userId} THEN 'owner' ELSE pc.role END as my_role
                FROM projects p
                LEFT JOIN project_collaborators pc ON p.id = pc.project_id AND pc.user_id = ${userId}
                  AND pc.removed_at IS NULL AND pc.accepted_at IS NOT NULL
                WHERE p.deleted_at IS NULL
                  AND (p.user_id = ${userId} OR pc.id IS NOT NULL)
                ORDER BY p.created_at DESC
                LIMIT ${actualLimit} OFFSET ${actualOffset}
              `
            : await sql`
                SELECT p.id, p.name, p.description, p.current_phase, p.status, p.created_at,
                       p.project_type, p.tags, 'owner' as my_role
                FROM projects p
                WHERE p.user_id = ${userId} AND p.deleted_at IS NULL
                ORDER BY p.created_at DESC
                LIMIT ${actualLimit} OFFSET ${actualOffset}
              `

          // Get total count for pagination info
          const [{ count }] = includeShared
            ? await sql`
                SELECT COUNT(DISTINCT p.id)::int as count
                FROM projects p
                LEFT JOIN project_collaborators pc ON p.id = pc.project_id AND pc.user_id = ${userId}
                  AND pc.removed_at IS NULL AND pc.accepted_at IS NOT NULL
                WHERE p.deleted_at IS NULL AND (p.user_id = ${userId} OR pc.id IS NOT NULL)
              `
            : await sql`
                SELECT COUNT(*)::int as count FROM projects WHERE user_id = ${userId} AND deleted_at IS NULL
              `

          const data = brief
            ? projects.map((p: Record<string, unknown>) => ({
                ...projectBrief(p),
                role: p.my_role
              }))
            : projects.map((p: Record<string, unknown>) => ({
                id: p.id,
                name: p.name,
                description: truncate(p.description as string, 100),
                phase: p.current_phase,
                status: p.status,
                project_type: p.project_type,
                tags: p.tags,
                role: p.my_role,
                created_at: p.created_at
              }))

          return mcpResponse({
            projects: data,
            pagination: { total: count, limit: actualLimit, offset: actualOffset }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update project
    // ==========================================
    server.tool(
      "update_project",
      "Update project fields including type, tags, status, priority, and description.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        name: z.string().optional().describe("New project name"),
        description: z.string().optional().describe("New description"),
        projectType: z.enum(["product","client-software","client-physical","client-service","internal","research"]).optional().describe("Project type"),
        tags: z.array(z.string()).optional().describe("Replace tags array"),
        status: z.enum(["planning","in-progress","review","completed","on-hold"]).optional().describe("Project status"),
        priority: z.enum(["low","medium","high","critical"]).optional().describe("Project priority"),
        health: z.enum(["excellent","good","attention","critical"]).optional().describe("Project health"),
        githubRepoUrl: z.string().optional().describe("GitHub repository URL"),
      },
      async ({ projectId, name, description, projectType, tags, status, priority, health, githubRepoUrl }) => {
        try {
          requireMcpScope("write")
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          await requireMcpProjectWriteAccess(resolvedId)

          const updates: Record<string, unknown> = {}
          if (name !== undefined) updates.name = name
          if (description !== undefined) updates.description = description
          if (projectType !== undefined) updates.project_type = projectType
          if (tags !== undefined) updates.tags = tags
          if (status !== undefined) updates.status = status
          if (priority !== undefined) updates.priority = priority
          if (health !== undefined) updates.health = health
          if (githubRepoUrl !== undefined) updates.github_repo_url = githubRepoUrl

          if (Object.keys(updates).length === 0) return mcpError("No fields to update")

          const setClauses = Object.keys(updates)
          const values = Object.values(updates)

          const [updated] = await sql.query(
            `UPDATE projects SET ${setClauses.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = NOW() WHERE id = $1 RETURNING id, name, project_type, tags, status, priority, health`,
            [resolvedId, ...values]
          )

          return mcpResponse({ updated: true, project: updated })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List phases
    // ==========================================
    server.tool(
      "list_phases",
      "List all phases for a project. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        brief: z.boolean().optional().describe("Return minimal fields"),
      },
      async ({ projectId, brief }) => {
        try {
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const hasAccess = await verifyMcpProjectOwnership(resolvedId)
          if (!hasAccess) return mcpError("Project not found or access denied")

          const phases = await sql`
            SELECT pp.id, pp.phase_name, pp.status, pp.started_at, pp.completed_at
            FROM project_phases pp
            WHERE pp.project_id = ${resolvedId}
            ORDER BY pp.started_at ASC
          `

          const data = brief
            ? phases.map(p => ({ name: p.phase_name, status: p.status }))
            : phases

          return mcpResponse({ phases: data })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Transition phase
    // ==========================================
    server.tool(
      "transition_phase",
      "Transition a project to the next phase. Requires write access. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        newPhase: z.enum(["ideation", "architecture", "construction", "testing", "deployment", "maintenance"]).describe("The new phase"),
        reason: z.string().describe("Reason for transition"),
      },
      async ({ projectId, newPhase, reason }) => {
        try {
          requireMcpScope("write")
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          // Check write access (editors and admins can transition)
          await requireMcpProjectWriteAccess(resolvedId)

          const [result] = await sql`
            SELECT * FROM transition_to_phase(${resolvedId}, ${newPhase}, 'mcp-agent', ${reason})
          `

          return mcpResponse({ transitioned: true, phase: newPhase, id: result?.id })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Get project execution plan
    // ==========================================
    server.tool(
      "get_execution_plan",
      "Get execution plan (steps/dependencies). Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        brief: z.boolean().optional().describe("Return only id, title, status, deps"),
        limit: z.number().optional().describe("Limit number of steps returned"),
      },
      async ({ projectId, brief, limit }) => {
        try {
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const hasAccess = await verifyMcpProjectOwnership(resolvedId)
          if (!hasAccess) return mcpError("Project not found or access denied")

          const actualLimit = limit || 50

          const steps = await sql`
            SELECT ps.id, ps.title, ps.status, ps.assigned_agent, ps.order_index,
                   array_agg(DISTINCT sd.depends_on_step_id) FILTER (WHERE sd.depends_on_step_id IS NOT NULL) as deps
            FROM project_steps ps
            LEFT JOIN step_dependencies sd ON ps.id = sd.step_id
            WHERE ps.project_id = ${resolvedId}
              AND ps.deleted_at IS NULL
            GROUP BY ps.id
            ORDER BY ps.order_index
            LIMIT ${actualLimit}
          `

          const data = brief
            ? steps.map(s => ({ id: s.id, title: truncate(s.title as string, 50), status: s.status, deps: s.deps }))
            : steps.map(s => ({ ...s, title: truncate(s.title as string, 80) }))

          return mcpResponse({ steps: data, count: steps.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Add progress note
    // ==========================================
    server.tool(
      "add_progress_note",
      "Add a progress note to track development progress. Requires write access. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        stepId: z.string().optional().describe("The step ID (optional)"),
        noteType: z.enum(["milestone", "blocker", "decision", "update"]).describe("Type of note"),
        title: z.string().optional().describe("Note title"),
        content: z.string().describe("Note content"),
      },
      async ({ projectId, stepId, noteType, title, content }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          // Check write access
          await requireMcpProjectWriteAccess(resolvedId)

          if (stepId) {
            const stepError = await stepWriteError(stepId, resolvedId)
            if (stepError) return mcpError(stepError)
          }

          const [note] = await sql`
            INSERT INTO progress_notes (project_id, step_id, author_type, author_name, note_type, title, content, user_id)
            VALUES (${resolvedId}, ${stepId || null}, 'agent', 'mcp-client', ${noteType}, ${title || null}, ${content}, ${userId})
            RETURNING id, note_type, title
          `

          return mcpResponse({ added: true, id: note.id, type: note.note_type })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Get project tasks (for Kanban/Gantt)
    // ==========================================
    server.tool(
      "get_project_tasks",
      "Get tasks for a project. Uses active project if projectId not specified. Set includeSubtasks to nest child tasks under their parents.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        brief: z.boolean().optional().describe("Return only id, title, status, agent"),
        status: z.string().optional().describe("Filter by status key (built-in: pending/in-progress/completed/blocked/paused/failed, or a custom project status key)"),
        includeSubtasks: z.boolean().optional().describe("Nest subtasks under their parent tasks"),
        limit: z.number().optional().describe("Limit results"),
      },
      async ({ projectId, brief, status, includeSubtasks, limit }) => {
        try {
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const hasAccess = await verifyMcpProjectOwnership(resolvedId)
          if (!hasAccess) return mcpError("Project not found or access denied")

          const actualLimit = limit || 30

          // Build dynamic query based on status filter
          const tasks = status
            ? await sql`
                SELECT ps.id, ps.title, ps.status, ps.assigned_agent, ps.order_index,
                       ps.parent_task_id, ps.progress, ps.priority, ps.tags
                FROM project_steps ps
                WHERE ps.project_id = ${resolvedId}
                  AND ps.status = ${status}
                  AND ps.deleted_at IS NULL
                ORDER BY ps.order_index ASC
                LIMIT ${actualLimit}
              `
            : await sql`
                SELECT ps.id, ps.title, ps.status, ps.assigned_agent, ps.order_index,
                       ps.parent_task_id, ps.progress, ps.priority, ps.tags
                FROM project_steps ps
                WHERE ps.project_id = ${resolvedId}
                  AND ps.deleted_at IS NULL
                ORDER BY ps.order_index ASC
                LIMIT ${actualLimit}
              `

          if (includeSubtasks) {
            const parents = tasks.filter(t => !t.parent_task_id)
            const children = tasks.filter(t => !!t.parent_task_id)
            const nested = parents.map(p => ({
              id: p.id,
              title: truncate(p.title as string, 80),
              status: p.status,
              agent: p.assigned_agent,
              progress: p.progress,
              priority: p.priority,
              tags: p.tags,
              subtasks: children
                .filter(c => c.parent_task_id === p.id)
                .map(c => ({ id: c.id, title: truncate(c.title as string, 80), status: c.status, progress: c.progress })),
            }))
            return mcpResponse({ tasks: nested, count: parents.length, subtaskCount: children.length })
          }

          const data = brief
            ? tasks.map(taskBrief)
            : tasks.map(t => ({ ...t, title: truncate(t.title as string, 80) }))

          return mcpResponse({ tasks: data, count: tasks.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create task (supports subtasks)
    // ==========================================
    server.tool(
      "create_task",
      "DEFAULT for project work. Creates a project step — the unit the Kanban, Gantt, Flow, Roadmap, health and progress views all read, and the only one that supports dependencies, phases and subtasks. If the work belongs to a project, it belongs here, NOT in create_todo. Use create_todo only for personal items, owner-only actions (rotate a key, toggle a dashboard setting, make a call) and cross-domain links. Pass parentTaskId to create a SUBTASK. Requires write access.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        title: z.string().describe("Task title"),
        description: z.string().optional(),
        status: z.string().optional().describe("Board column, when you know it. Otherwise give kind and the column follows: fix or asked_now start in Up next (pending), idea waits in Requests (requested). With neither, a title naming a fault (Fix: ..., ... is broken) starts in Up next; anything else in Requests."),
        agent: z.string().max(80).optional().describe("Your name as an agent (your session or folder name). Shown on the card as who made it; defaults to the name of your API key"),
        kind: z.enum(["fix", "asked_now", "idea"]).optional().describe("What the card is: fix (something found broken), asked_now (the owner asked for it now; quote them in the description), idea (a feature or thought for later)"),
        // 'urgent' was missing here while create_todo accepted it, so urgent
        // project work could not be expressed as a task at all — a quiet reason
        // agents routed 492 items to todos instead. Allowed by migration 056.
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
        parentTaskId: z.string().optional().describe("Parent task ID — makes this a subtask"),
        tags: z.array(z.string()).optional(),
        dueDate: z.string().optional().describe("Due date, ISO 8601"),
        estimatedHours: z.number().optional(),
        phase: z.string().optional(),
        workKind: z.enum(["task", "initiative", "upkeep", "owner"]).optional().describe("'owner' for something only the owner can do (keys, dashboards, accounts, payments): shown as Needs you and never sent to an agent. 'initiative' for a campaign, phase or sprint whose tasks sit under it (never in progress itself; its tasks are); 'upkeep' for an agent's maintenance work; default 'task'."),
        rationale: z.string().optional().describe("Why this exists: recorded as why.rationale in its 5W+H envelope (the agent contract asks for one on every create)"),
      },
      async ({ projectId, title, description, status, kind, priority, parentTaskId, tags, dueDate, estimatedHours, phase, workKind, rationale, agent }) => {
        try {
          requireMcpScope("write")
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)
          await requireMcpProjectWriteAccess(resolvedId)

          // Owner, 2026-11-16: "I don't think all 84 of those should be in up next rightnow". Up next means in line for
          // an agent now, so a new card waits in Requests unless it is asked for now.
          // Owner, 2026-11-19: a fix or something asked for now goes to Up next; ideas wait (lib/tasks/column.ts).
          const statusKey = startingColumn({ status, kind, title })
          // Owner, 2026-11-16: "some tasks really do need to get broken down into actionable steps but we need a good way to see
          // that". An initiative holds tasks; agents take the tasks, so the initiative itself is never in progress.
          if (workKind === "initiative" && statusKey === "in-progress") return mcpError("An initiative is never in progress itself: put it in Up next and take one of its tasks")
          const BUILTIN = ["requested", "pending", "in-progress", "completed", "blocked", "paused", "failed", "closed"]
          if (!BUILTIN.includes(statusKey)) {
            const custom = await sql`
              SELECT 1 FROM project_statuses
              WHERE project_id = ${resolvedId} AND key = ${statusKey} AND deleted_at IS NULL
            `
            if (custom.length === 0) return mcpError(`Invalid status: ${statusKey}`)
          }
          if (parentTaskId) {
            const [parent] = await sql`
              SELECT id FROM project_steps
              WHERE id = ${parentTaskId} AND project_id = ${resolvedId} AND deleted_at IS NULL
            `
            if (!parent) return mcpError("Parent task not found in this project")
          }

          const [maxRow] = await sql`
            SELECT COALESCE(MAX(order_index), 0) AS max_order
            FROM project_steps WHERE project_id = ${resolvedId} AND deleted_at IS NULL
          `
          // Who made the card (owner, 2026-11-19: "each card shows who made it"): the agent's own name, else its key's.
          const ctx = getMcpContext()
          const [keyRow] = agent?.trim() ? [] : await sql`SELECT name FROM api_keys WHERE id = ${ctx.apiKeyId}`.catch(() => [])
          const createdBy = (agent?.trim() || (keyRow as { name?: string } | undefined)?.name || "agent").slice(0, 80)
          const [task] = await sql`
            INSERT INTO project_steps (
              project_id, title, description, status, phase, stage,
              estimated_hours, priority, order_index, parent_task_id, tags, end_date, work_kind, progress, created_by
            ) VALUES (
              ${resolvedId}, ${title}, ${description || ""}, ${statusKey},
              -- phase and stage are NOT NULL. Writing "" left every step in an
              -- unnamed bucket, which made the Roadmap view useless. Fall back
              -- to the project's own current_phase instead.
              COALESCE(
                NULLIF(${phase || ""}, ''),
                (SELECT NULLIF(current_phase, '') FROM projects WHERE id = ${resolvedId}),
                'planning'
              ),
              ${"backlog"},
              ${estimatedHours ?? 0}, ${priority || null}, ${(maxRow.max_order || 0) + 1},
              ${parentTaskId || null},
              ${(tags || []).map(t => String(t).trim()).filter(Boolean).slice(0, 20)}::text[],
              ${dueDate || null},
              ${workKind || "task"},
              -- A task created already done is 100%, not 0% (card 9e6284c8: a completed task read 0%).
              CASE WHEN step_status_kind(${resolvedId}::uuid, ${statusKey}) = 'done' THEN 100 ELSE 0 END,
              ${createdBy}
            )
            RETURNING id, title, status, parent_task_id
          `
          // Program 1 F1 (card cfc3cf90): every create carries its 5W+H envelope, with the rationale the agent gave.
          if (task?.id) await stampEnvelope("project_steps", task.id, { type: "task", title: title, summary: description, rationale, userId: getMcpUserId(), projectId: resolvedId })
          return mcpResponse({
            created: true,
            id: task.id,
            title: task.title,
            status: task.status,
            isSubtask: !!task.parent_task_id,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Propose a feature (a card in Requests for the owner to approve)
    // ==========================================
    server.tool(
      "propose_feature",
      "Propose a feature for the owner to approve. Owner, 2026-11-16: 'I really want to focus on the user flow or the users goals, and then the agent comes up with the details in between. Or at the very least proposes features to me clearly and i can approve them.' Use it when walking a goal or reading code shows something missing between the steps. It files a card in the project's Requests column saying the goal, what it does, what is delivered, how it will be proved and why. The owner approves by moving it to Up next, which sends it to an agent; nothing is built before that. One feature per call; never propose an error fix (errors are fixed, not proposed).",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        title: z.string().describe("What the feature does, in a few words: 'Search finds tasks by their words', not 'Improve search'"),
        goal: z.string().describe("The person's goal it serves, in their words"),
        useCase: z.string().optional().describe("The use case name in People and flows, when there is one"),
        what: z.string().describe("What it does, as the person would see it"),
        deliverable: z.string().describe("What is delivered when it is done"),
        proof: z.string().describe("What will be seen or run, and where, to prove it works"),
        why: z.string().describe("What showed it is missing"),
        foundBy: z.enum(["walk", "reading", "discussion", "scan"]).optional(),
        parentTaskId: z.string().optional().describe("The initiative or task it belongs under"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
      },
      async (args) => {
        try {
          requireMcpScope("write")
          const [resolvedId, error] = resolveProjectId(args.projectId)
          if (!resolvedId) return mcpError(error!)
          await requireMcpProjectWriteAccess(resolvedId)
          const { readProposal, proposalText } = await import("@/lib/work/proposal")
          const { proposal, errors } = readProposal(args as Record<string, unknown>)
          if (!proposal) return mcpError(`The proposal is not complete: ${errors.join("; ")}`)
          if (args.parentTaskId) {
            const [parent] = await sql`SELECT id FROM project_steps WHERE id = ${args.parentTaskId} AND project_id = ${resolvedId} AND deleted_at IS NULL`
            if (!parent) return mcpError("Parent task not found in this project")
          }
          // The same feature proposed twice is one card.
          const [same] = await sql`
            SELECT id FROM project_steps WHERE project_id = ${resolvedId} AND deleted_at IS NULL AND status IN ('requested', 'pending', 'in-progress', 'blocked') AND lower(title) = lower(${proposal.title})
          `
          if (same) {
            // Proposing it again with a use case ties the waiting card to it (the gap "request with no use case" closes).
            if (proposal.useCase) await sql`UPDATE project_steps SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{proposal,useCase}', to_jsonb(${proposal.useCase}::text), true), updated_at = NOW() WHERE id = ${same.id}`
            return mcpResponse({ created: false, id: same.id, useCase: proposal.useCase ?? null, note: proposal.useCase ? `Already on the board; now tied to the use case "${proposal.useCase}".` : "A card with this title is already on the board; add to it rather than proposing it again." })
          }
          const [maxRow] = await sql`SELECT COALESCE(MAX(order_index), 0) AS max_order FROM project_steps WHERE project_id = ${resolvedId} AND deleted_at IS NULL`
          const [card] = await sql`
            INSERT INTO project_steps (project_id, title, description, status, phase, stage, estimated_hours, priority, order_index, parent_task_id, tags, metadata, work_kind)
            VALUES (
              ${resolvedId}, ${proposal.title}, ${proposalText(proposal)}, 'requested',
              COALESCE((SELECT NULLIF(current_phase, '') FROM projects WHERE id = ${resolvedId}), 'planning'), ${"backlog"},
              0, ${args.priority || null}, ${(maxRow.max_order || 0) + 1}, ${args.parentTaskId || null},
              ARRAY['proposal']::text[], ${JSON.stringify({ proposal })}::jsonb, 'task'
            )
            RETURNING id, title, status
          `
          // A feature serves a person's goal (owner, 2026-11-24: "creating the people and flows as options so that we
          // create goals based on feature requests"): with no use case behind it, the agent writes one as an option.
          const { loadFlows } = await import("@/lib/people/store")
          const named = (proposal.useCase ?? "").trim().toLowerCase()
          const flowsNow = await loadFlows(resolvedId)
          const hasUseCase = !!named && flowsNow.doc.flows.some((f) => f.name.trim().toLowerCase() === named)
          return mcpResponse({
            created: true, id: card.id, title: card.title, status: card.status, useCaseFound: hasUseCase,
            next_actions: [
              ...(hasUseCase ? [] : [`No use case in this project's People and flows ${named ? `is called "${proposal.useCase}"` : "is named"} for this feature. Propose one as an option now: add the person (if new) and the use case with its steps to People and flows (PUT /api/projects/${resolvedId}/people, agent: true; it waits for the owner's review). Then call propose_feature again with the same title and useCase set to that name: it ties this card to the use case.`]),
              "The owner approves it by moving it to Up next (it is then sent to an agent) or sets it aside. Do not build it before that.",
              "Propose the next feature the goal needs, one per call.",
            ],
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update task
    // ==========================================
    server.tool(
      "update_task",
      "Update a task/subtask: status, progress, title, description, priority, tags, due date, or move it to another project (projectId; its subtasks go with it). Requires write access to both projects.",
      {
        taskId: z.string().describe("The task ID: the full id, or its first 6+ characters (as gates prints it)"),
        title: z.string().optional(),
        description: z.string().optional(),
        status: z.string().optional().describe("Status key (built-in or custom project status)"),
        priority: z.enum(["low", "medium", "high", "urgent"]).nullable().optional(),
        progress: z.number().min(0).max(100).optional(),
        tags: z.array(z.string()).optional().describe("Replaces the full tag list"),
        dueDate: z.string().nullable().optional(),
        workKind: z.enum(["task", "initiative", "upkeep", "owner"]).optional().describe("'owner' for something only the owner can do (keys, dashboards, accounts, payments): shown as Needs you and never sent to an agent. Change what kind of card it is. An initiative is never in progress itself."),
        projectId: z.string().uuid().optional().describe("Move the task, with its subtasks, to this project: for work filed on the wrong project. A subtask cannot be moved on its own."),
        reason: z.string().max(500).optional().describe("Why the card will not be done. Required with status 'closed' (obsolete, duplicate, decided against); shown on the card"),
        claimedBy: z.string().max(80).optional().describe("Your agent name: send it with every move, so the Now view can say who moved the card. With status 'in-progress' it marks you as holding the card, so the board shows who has it. Moving it out of in-progress lets go."),
      },
      async ({ taskId: taskIdInput, title, description, status, priority, progress, tags, dueDate, claimedBy, workKind, projectId, reason }) => {
        try {
          requireMcpScope("write")
          const taskId = await resolveStepId(sql as never, getMcpUserId(), taskIdInput)
          const [found] = await sql`
            SELECT project_id, status, work_kind, parent_task_id, claimed_by_id FROM project_steps WHERE id = ${taskId} AND deleted_at IS NULL
          `
          if (!found) return mcpError("Task not found")
          let step = found
          if (projectId && projectId !== found.project_id) {
            // Filed on the wrong project: it moves with its subtasks. Dependencies on cards of the old project are
            // dropped, since a card cannot wait on another project's card.
            if (found.parent_task_id) return mcpError("A subtask moves with its parent: move the parent task")
            await requireMcpProjectWriteAccess(found.project_id)
            await requireMcpProjectWriteAccess(projectId)
            const ids = (await sql`
              WITH RECURSIVE tree AS (
                SELECT id FROM project_steps WHERE id = ${taskId}
                UNION ALL SELECT s.id FROM project_steps s JOIN tree ON s.parent_task_id = tree.id
              ) SELECT id FROM tree
            `).map((r) => String(r.id))
            await sql`
              DELETE FROM step_dependencies
               WHERE (step_id = ANY(${ids}::uuid[])) <> (depends_on_step_id = ANY(${ids}::uuid[]))
            `
            await sql`UPDATE project_steps SET project_id = ${projectId}, updated_at = NOW() WHERE id = ANY(${ids}::uuid[])`
            step = { ...found, project_id: projectId }
          }
          const kindAfter = workKind ?? step.work_kind
          const statusAfter = status ?? step.status
          if (kindAfter === "initiative" && statusAfter === "in-progress") {
            return mcpError("An initiative is never in progress itself: put it in Up next (or leave it where it is) and take one of its tasks")
          }
          await requireMcpProjectWriteAccess(step.project_id)
          // Closing says why (owner, 2026-11-19): agents read it before proposing the same thing again.
          if (status === "closed" && !reason?.trim()) return mcpError("Closing a card needs a reason: pass reason (obsolete, duplicate of <id>, or decided against, and why)")
          const closedNote = status === "closed" ? JSON.stringify({ closed: { why: reason!.trim(), at: new Date().toISOString(), by: claimedBy?.trim() || "agent" } }) : null

          let statusKind: string | null = null
          if (status) {
            const BUILTIN = ["requested", "pending", "in-progress", "completed", "blocked", "paused", "failed", "closed"]
            if (!BUILTIN.includes(status)) {
              const custom = await sql`
                SELECT 1 FROM project_statuses
                WHERE project_id = ${step.project_id} AND key = ${status} AND deleted_at IS NULL
              `
              if (custom.length === 0) return mcpError(`Invalid status: ${status}`)
            }
            const [kindRow] = await sql`SELECT step_status_kind(${step.project_id}::uuid, ${status}) AS kind`
            statusKind = kindRow?.kind ?? null
          }
          const setPriority = priority !== undefined
          const setTags = Array.isArray(tags)
          const setDue = dueDate !== undefined
          const cleanTags = setTags ? tags!.map(t => String(t).trim()).filter(Boolean).slice(0, 20) : null

          const [task] = await sql`
            UPDATE project_steps
            SET title = COALESCE(${title || null}, title),
                description = COALESCE(${description || null}, description),
                status = COALESCE(${status || null}, status),
                priority = CASE WHEN ${setPriority} THEN ${priority ?? null} ELSE priority END,
                progress = COALESCE(${progress ?? null}, CASE WHEN ${statusKind === "done"} THEN 100 END, progress),
                tags = CASE WHEN ${setTags} THEN ${cleanTags}::text[] ELSE tags END,
                end_date = CASE WHEN ${setDue} THEN ${dueDate ?? null}::timestamp ELSE end_date END,
                work_kind = COALESCE(${workKind || null}, work_kind),
                metadata = CASE WHEN ${closedNote}::text IS NOT NULL THEN COALESCE(metadata, '{}'::jsonb) || ${closedNote}::jsonb ELSE metadata END,
                -- In progress only while an agent holds it (lib/work/pipeline.ts): taking it records who, leaving lets go.
                claimed_by_id = CASE WHEN ${status || null}::text = 'in-progress' THEN COALESCE(${claimedBy || null}, claimed_by_id, 'agent')
                                     WHEN ${status || null}::text IS NOT NULL THEN NULL ELSE claimed_by_id END,
                claimed_by_type = CASE WHEN ${status || null}::text = 'in-progress' THEN 'agent' WHEN ${status || null}::text IS NOT NULL THEN NULL ELSE claimed_by_type END,
                claimed_at = CASE WHEN ${status || null}::text = 'in-progress' THEN COALESCE(claimed_at, NOW()) WHEN ${status || null}::text IS NOT NULL THEN NULL ELSE claimed_at END,
                completed_at = CASE WHEN ${statusKind === "done"} THEN NOW()
                                    WHEN ${statusKind !== null && statusKind !== "done"} THEN NULL
                                    ELSE completed_at END,
                updated_at = NOW()
            WHERE id = ${taskId} AND deleted_at IS NULL
              AND set_config('app.mover', ${moverName({ by: claimedBy, holder: step.claimed_by_id })}, true) IS NOT NULL
            RETURNING id, title, status, progress, parent_task_id
          `
          return mcpResponse({
            updated: true,
            id: task.id,
            status: task.status,
            progress: task.progress,
            isSubtask: !!task.parent_task_id,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Add task comment
    // ==========================================
    server.tool(
      "add_task_comment",
      "Add a comment to a task — use to leave progress notes, findings, or handoff context visible in the board UI. Requires write access.",
      {
        taskId: z.string().describe("The task ID: the full id, or its first 6+ characters (as gates prints it)"),
        body: z.string().describe("Comment text (markdown ok)"),
        authorLabel: z.string().optional().describe("Display label, e.g. the agent name (default 'agent')"),
      },
      async ({ taskId: taskIdInput, body, authorLabel }) => {
        try {
          requireMcpScope("write")
          const taskId = await resolveStepId(sql as never, getMcpUserId(), taskIdInput)
          const [step] = await sql`
            SELECT project_id FROM project_steps WHERE id = ${taskId} AND deleted_at IS NULL
          `
          if (!step) return mcpError("Task not found")
          await requireMcpProjectWriteAccess(step.project_id)

          const userId = getMcpUserId()
          const [comment] = await sql`
            INSERT INTO step_comments (step_id, project_id, user_id, body, author_label)
            VALUES (${taskId}, ${step.project_id}, ${userId}, ${body.trim()}, ${authorLabel || "agent"})
            RETURNING id, created_at
          `
          return mcpResponse({ commented: true, id: comment.id })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Assign task to agent
    // ==========================================
    server.tool(
      "assign_task",
      "Assign a task to an AI agent. Requires write access.",
      {
        taskId: z.string().describe("The task ID: the full id, or its first 6+ characters (as gates prints it)"),
        agentName: z.enum(["v0", "claude", "gemini", "gpt"]).describe("The agent name"),
      },
      async ({ taskId: taskIdInput, agentName }) => {
        try {
          requireMcpScope("write")
          const taskId = await resolveStepId(sql as never, getMcpUserId(), taskIdInput)

          // Get the step's project to check write access
          const [step] = await sql`
            SELECT project_id FROM project_steps WHERE id = ${taskId}
          `
          if (!step) return mcpError("Task not found")

          // Check write access on the project
          await requireMcpProjectWriteAccess(step.project_id)

          await sql`SELECT * FROM assign_task_to_agent(${taskId}, ${agentName})`

          return mcpResponse({ assigned: true, taskId, agent: agentName })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List documents
    // ==========================================
    server.tool(
      "list_documents",
      "List documents for a project. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        type: z.enum(["file", "page"]).optional().describe("Filter by type (file=Blob, page=KB)"),
        brief: z.boolean().optional().describe("Return only id, title, type"),
        limit: z.number().optional().describe("Limit results"),
      },
      async ({ projectId, type, brief, limit }) => {
        try {
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const hasAccess = await verifyMcpProjectOwnership(resolvedId)
          if (!hasAccess) return mcpError("Project not found or access denied")

          const actualLimit = limit || 30

          let documents
          if (type === "file") {
            documents = await sql`
              SELECT d.id, d.title, d.category, 'file' as type
              FROM documents d
              WHERE d.project_id = ${resolvedId} AND d.deleted_at IS NULL AND d.blob_key IS NOT NULL
              ORDER BY d.created_at DESC LIMIT ${actualLimit}
            `
          } else if (type === "page") {
            documents = await sql`
              SELECT d.id, d.title, d.category, 'page' as type
              FROM documents d
              WHERE d.project_id = ${resolvedId} AND d.deleted_at IS NULL AND d.blob_key IS NULL
              ORDER BY d.created_at DESC LIMIT ${actualLimit}
            `
          } else {
            documents = await sql`
              SELECT d.id, d.title, d.category, CASE WHEN d.blob_key IS NOT NULL THEN 'file' ELSE 'page' END as type
              FROM documents d
              WHERE d.project_id = ${resolvedId} AND d.deleted_at IS NULL
              ORDER BY d.created_at DESC LIMIT ${actualLimit}
            `
          }

          const data = brief ? documents.map(docBrief) : documents

          return mcpResponse({ documents: data, count: documents.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Read document content
    // ==========================================
    server.tool(
      "read_document",
      "Read document content (pages) or get URL (files). Use maxLength to limit content size.",
      {
        documentId: z.string().describe("The document ID"),
        maxLength: z.number().optional().describe("Max content length (default 2000 chars, saves tokens)"),
        version: z.number().int().positive().optional().describe("Read a past version instead of the current one (see list_document_versions)"),
      },
      async ({ documentId, maxLength, version }) => {
        try {
          // verifyMcpDocumentOwnership now includes collaborator access
          const hasAccess = await verifyMcpDocumentOwnership(documentId)
          if (!hasAccess) return mcpError("Document not found or access denied")

          const contentLimit = maxLength || 2000

          if (version !== undefined) {
            const [past] = await sql`
              SELECT cv.version, cv.title, cv.content, cv.category, cv.doc_type, cv.edited_by, cv.superseded_by, cv.created_at, d.version AS current_version
              FROM document_content_versions cv
              JOIN documents d ON d.id = cv.document_id
              WHERE cv.document_id = ${documentId} AND cv.version = ${version}
            `
            if (!past) return mcpError(`Version ${version} not found for this document (see list_document_versions)`)
            return mcpResponse({
              id: documentId,
              version: past.version,
              currentVersion: past.current_version,
              title: past.title,
              type: "page",
              content: truncate(past.content as string, contentLimit),
              truncated: past.content && (past.content as string).length > contentLimit,
              editedBy: past.edited_by,
              supersededBy: past.superseded_by,
              supersededAt: past.created_at,
            })
          }

          const [doc] = await sql`
            SELECT d.id, d.title, d.content, d.blob_key, d.blob_url FROM documents d
            WHERE d.id = ${documentId}
          `

          if (!doc) return mcpError("Document not found")

          const isFile = !!doc.blob_key
          return mcpResponse({
            id: doc.id,
            title: doc.title,
            type: isFile ? "file" : "page",
            content: isFile ? null : truncate(doc.content as string, contentLimit),
            url: isFile ? (doc.blob_url || `/api/documents/${doc.id}/download`) : null,
            truncated: doc.content && (doc.content as string).length > contentLimit
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create document (Knowledge Base Page)
    // ==========================================
    server.tool(
      "create_document",
      "Create a new knowledge base page. Requires write access. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        title: z.string().describe("Document title"),
        content: z.string().describe("Markdown content"),
        category: z.string().optional().describe("Category"),
        docType: z.enum(["architecture","api","ui_ux","requirements","testing","deployment","general"]).optional().describe("Document type (default: general)"),
        rationale: z.string().optional().describe("Why this exists: recorded as why.rationale in its 5W+H envelope (the agent contract asks for one on every create)"),
      },
      async ({ projectId, title, content, category, docType, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          // Check write access
          await requireMcpProjectWriteAccess(resolvedId)

          // Some clients HTML-encode their payload before calling ("Product &amp;
          // Thesis"). Normalise at the boundary — see lib/text/decode-entities.ts.
          const cleanTitle = decodeTitleEntities(title)
          const cleanContent = decodeMarkdownAmpEntities(content)

          // Calculate content size in bytes
          const contentSize = Buffer.byteLength(cleanContent, 'utf8')

          const [doc] = await sql`
            INSERT INTO documents(project_id, title, content, category, doc_type, blob_key, file_type, file_size, user_id)
            VALUES(${resolvedId}, ${cleanTitle}, ${cleanContent}, ${category || "general"}, ${docType || "general"}, NULL, 'text/markdown', ${contentSize}, ${userId})
            RETURNING id, title
          `
          // Program 1 F1 (card cfc3cf90): every create carries its 5W+H envelope, with the rationale the agent gave.
          if (doc?.id) await stampEnvelope("documents", doc.id, { type: "document", title: cleanTitle, summary: null, rationale, userId: userId, projectId: resolvedId })

          return mcpResponse({ created: true, id: doc.id, title: doc.title })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update document (Knowledge Base Page)
    // ==========================================
    // Documents were write-once: no MCP tool edited them and the REST PATCH
    // never touched content, so every correction became a new "addendum" doc.
    server.tool(
      "update_document",
      "Edit an existing knowledge base page in place: change its title, category or type, and replace or append to its content. Use this instead of creating an addendum document. mode='append' adds text to the end without resending the whole document, and is safe against concurrent edits. mode='replace' (default) overwrites the body. Every change to title or content keeps the prior state as a numbered version, so an edit can be undone with restore_document_version. Uploaded files can be renamed or recategorised but their content cannot be edited. Requires write access.",
      {
        documentId: z.string().describe("The document ID"),
        title: z.string().optional().describe("New title"),
        content: z.string().optional().describe("Markdown. Replaces the body (mode=replace) or is added to the end (mode=append)"),
        mode: z.enum(["replace", "append"]).optional().describe("How content is applied (default: replace)"),
        category: z.string().optional().describe("New category"),
        docType: z.enum(["architecture","api","ui_ux","requirements","testing","deployment","general"]).optional().describe("New document type"),
      },
      async ({ documentId, title, content, mode, category, docType }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (title === undefined && content === undefined && category === undefined && docType === undefined) {
            return mcpError("Nothing to update: pass at least one of title, content, category, docType")
          }
          if (mode !== undefined && content === undefined) {
            return mcpError("mode applies to content: pass content along with mode")
          }

          const cleanTitle = title === undefined ? undefined : decodeTitleEntities(title).trim()
          if (cleanTitle !== undefined && cleanTitle === "") {
            return mcpError("title cannot be empty")
          }
          const cleanContent = content === undefined ? undefined : decodeMarkdownAmpEntities(content)
          const applyMode = mode ?? "replace"

          const [existing] = await sql`
            SELECT id, project_id, blob_key, documentation_5wh
            FROM documents
            WHERE id = ${documentId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Document not found or access denied")

          // "No such document" and "no access to its project" return the same
          // message, so document ids can't be probed. View-only collaborators
          // already know the doc exists, so they get the specific reason.
          try {
            await requireMcpProjectWriteAccess(existing.project_id as string)
          } catch (accessError: unknown) {
            const reason = accessError instanceof Error ? accessError.message : ""
            return mcpError(reason.includes("view-only") ? reason : "Document not found or access denied")
          }

          if (cleanContent !== undefined && existing.blob_key) {
            return mcpError("This document is an uploaded file, so its content cannot be edited. Its title, category and type can still be changed.")
          }

          // Keep the 5W+H envelope's title in step with a rename.
          const { mergeEnvelopeForPatch, envelopeForSql } = await import("@/lib/api/envelope-helpers")
          const merged = mergeEnvelopeForPatch(
            existing.documentation_5wh as Record<string, unknown>,
            cleanTitle !== undefined ? { documentation_5wh: { what: { title: cleanTitle } } } : {},
            { userId, projectId: existing.project_id as string },
            { type: "document", title: cleanTitle, rationale: "Update via MCP update_document" },
          )
          const envelopeJson = merged.ok ? envelopeForSql(merged.envelope) : null

          const newContent = cleanContent ?? null
          const contentChanged = newContent !== null

          // The next-content expression is written out twice (content and
          // file_size) on purpose. Folding it into a CTE would read the row in
          // one snapshot and write it in another, so two concurrent appends
          // could both start from the same body and one would be lost. Inside a
          // single UPDATE, Postgres re-evaluates SET against the latest row
          // version, which is what makes append safe.
          const [doc] = await sql`
            UPDATE documents
            SET
              title             = COALESCE(${cleanTitle ?? null}, title),
              category          = COALESCE(${category ?? null}, category),
              doc_type          = COALESCE(${docType ?? null}, doc_type),
              content = CASE
                WHEN ${newContent}::text IS NULL THEN content
                WHEN ${applyMode} = 'append' AND COALESCE(content, '') <> ''
                  THEN regexp_replace(content, ${"\\s+$"}, '') || ${"\n\n"} || ${newContent}::text
                ELSE ${newContent}::text
              END,
              file_size = CASE
                WHEN ${newContent}::text IS NULL THEN file_size
                WHEN ${applyMode} = 'append' AND COALESCE(content, '') <> ''
                  THEN octet_length(regexp_replace(content, ${"\\s+$"}, '') || ${"\n\n"} || ${newContent}::text)
                ELSE octet_length(${newContent}::text)
              END,
              documentation_5wh = COALESCE(${envelopeJson}::jsonb, documentation_5wh),
              -- version is not set here: document_content_version_trigger
              -- (migration 054) bumps it and snapshots the replaced state
              -- whenever title or content actually changes.
              last_edited_by    = ${userId}
            WHERE id = ${documentId} AND deleted_at IS NULL
            RETURNING id, title, category, doc_type, version, file_size, length(content) AS content_length, updated_at
          `
          if (!doc) return mcpError("Document not found or access denied")

          return mcpResponse({
            updated: true,
            id: doc.id,
            title: doc.title,
            category: doc.category,
            docType: doc.doc_type,
            version: doc.version,
            contentMode: contentChanged ? applyMode : null,
            contentLength: doc.content_length,
            // file_size is BIGINT, which the Neon driver returns as a string.
            fileSize: doc.file_size === null ? null : Number(doc.file_size),
            updatedAt: doc.updated_at,
            envelopeUpdated: merged.ok,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List document versions
    // ==========================================
    server.tool(
      "list_document_versions",
      "List the past versions of a document, newest first. A version is recorded automatically every time the title or content changes, holding the state that was replaced. Read one with read_document({ documentId, version }); bring one back with restore_document_version.",
      {
        documentId: z.string().describe("The document ID"),
        limit: z.number().int().positive().max(100).optional().describe("Max versions to return (default 20)"),
      },
      async ({ documentId, limit }) => {
        try {
          const hasAccess = await verifyMcpDocumentOwnership(documentId)
          if (!hasAccess) return mcpError("Document not found or access denied")

          const [doc] = await sql`
            SELECT id, title, version, updated_at, last_edited_by
            FROM documents WHERE id = ${documentId} AND deleted_at IS NULL
          `
          if (!doc) return mcpError("Document not found or access denied")

          const rows = await sql`
            SELECT version, title, octet_length(content) AS bytes, edited_by, superseded_by, created_at
            FROM document_content_versions
            WHERE document_id = ${documentId}
            ORDER BY version DESC
            LIMIT ${limit ?? 20}
          `

          return mcpResponse({
            id: doc.id,
            current: {
              version: doc.version,
              title: doc.title,
              updatedAt: doc.updated_at,
              editedBy: doc.last_edited_by,
            },
            versions: rows.map((r: Record<string, unknown>) => ({
              version: r.version,
              title: r.title,
              // octet_length is INTEGER here, but keep the same Number() guard as fileSize
              bytes: r.bytes === null ? null : Number(r.bytes),
              editedBy: r.edited_by,
              supersededBy: r.superseded_by,
              supersededAt: r.created_at,
            })),
            count: rows.length,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Restore document version
    // ==========================================
    server.tool(
      "restore_document_version",
      "Restore a document's title and content from a past version. The state being replaced is itself kept as a new version, so a restore can be undone the same way. Category and type are left as they are. Requires write access.",
      {
        documentId: z.string().describe("The document ID"),
        version: z.number().int().positive().describe("Version to restore (see list_document_versions)"),
      },
      async ({ documentId, version }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const [existing] = await sql`
            SELECT project_id FROM documents WHERE id = ${documentId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Document not found or access denied")
          try {
            await requireMcpProjectWriteAccess(existing.project_id as string)
          } catch (accessError: unknown) {
            const reason = accessError instanceof Error ? accessError.message : ""
            return mcpError(reason.includes("view-only") ? reason : "Document not found or access denied")
          }

          // One statement: the trigger snapshots the current state, then the
          // restored title/content land. Past versions are never modified.
          const [doc] = await sql`
            UPDATE documents d
            SET title          = cv.title,
                content        = cv.content,
                file_size      = CASE WHEN d.blob_key IS NULL THEN octet_length(cv.content) ELSE d.file_size END,
                last_edited_by = ${userId}
            FROM document_content_versions cv
            WHERE cv.document_id = d.id
              AND cv.version = ${version}
              AND d.id = ${documentId}
              AND d.deleted_at IS NULL
            RETURNING d.id, d.title, d.version, d.file_size, d.updated_at
          `
          if (!doc) return mcpError(`Version ${version} not found for this document (see list_document_versions)`)

          return mcpResponse({
            restored: true,
            id: doc.id,
            restoredFromVersion: version,
            title: doc.title,
            version: doc.version,
            fileSize: doc.file_size === null ? null : Number(doc.file_size),
            updatedAt: doc.updated_at,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List agents
    // ==========================================
    server.tool(
      "list_agents",
      "List all AI agents and their current status. Use brief=true for minimal response.",
      {
        brief: z.boolean().optional().describe("Return only id, name, status, type (saves tokens)"),
      },
      async ({ brief }) => {
        try {
          // Agents are shared across all users (global resource), but the
          // step an agent is on belongs to one tenant: only show it to a
          // caller who can see that step's project.
          const userId = getMcpUserId()
          const rows = await sql`
            SELECT a.*, ps.id AS visible_task_id, ps.title as current_task_title
            FROM agents a
            LEFT JOIN project_steps ps
              ON a.current_task_id = ps.id AND ${visibleStepPredicate(userId)}
            ORDER BY a.name
          `
          const agents = rows.map(({ visible_task_id, ...a }: Record<string, unknown>) => ({
            ...a,
            current_task_id: visible_task_id ?? null,
          }))

          const data = brief
            ? agents.map((a: Record<string, unknown>) => ({
                id: a.id,
                name: a.name,
                status: a.status,
                type: a.type,
                current_task: a.current_task_title ? truncate(a.current_task_title as string, 40) : null
              }))
            : agents.map((a: Record<string, unknown>) => ({
                ...a,
                capabilities: truncate(a.capabilities as string, 100),
                current_task_title: truncate(a.current_task_title as string, 60)
              }))

          return mcpResponse({ agents: data, count: agents.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List collaborators
    // ==========================================
    server.tool(
      "list_collaborators",
      "List all collaborators for a project. Uses active project if projectId not specified.",
      {
        projectId: z.string().optional().describe("Project ID (uses active project if not specified)"),
        brief: z.boolean().optional().describe("Return only id, email, role"),
      },
      async ({ projectId, brief }) => {
        try {
          const [resolvedId, error] = resolveProjectId(projectId)
          if (!resolvedId) return mcpError(error!)

          const hasAccess = await verifyMcpProjectOwnership(resolvedId)
          if (!hasAccess) return mcpError("Project not found or access denied")

          // Get project owner
          const [project] = await sql`
            SELECT p.user_id, u.email as owner_email, u.display_name as owner_name
            FROM projects p
            JOIN users u ON p.user_id = u.id
            WHERE p.id = ${resolvedId}
          `

          // Get collaborators
          const collaborators = await sql`
            SELECT pc.id, pc.role, pc.added_at, u.email, u.display_name as name
            FROM project_collaborators pc
            JOIN users u ON pc.user_id = u.id
            WHERE pc.project_id = ${resolvedId}
            ORDER BY pc.added_at ASC
          `

          const data = brief
            ? {
                owner: { email: project.owner_email, role: "owner" },
                collaborators: collaborators.map((c: Record<string, unknown>) => ({
                  id: c.id,
                  email: c.email,
                  role: c.role
                }))
              }
            : {
                owner: {
                  email: project.owner_email,
                  name: project.owner_name,
                  role: "owner"
                },
                collaborators: collaborators.map((c: Record<string, unknown>) => ({
                  id: c.id,
                  email: c.email,
                  name: c.name,
                  role: c.role,
                  added_at: c.added_at
                }))
              }

          return mcpResponse({
            ...data,
            count: collaborators.length + 1 // +1 for owner
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // WORKSPACE BINDING TOOLS
    // ==========================================

    // ==========================================
    // Tool: Set active project (like gh repo set-default)
    // ==========================================
    server.tool(
      "set_active_project",
      "Set the active project for this API key. Includes owned and shared projects. Like 'gh repo set-default'.",
      {
        projectId: z.string().optional().describe("Project ID to set as active"),
        name: z.string().optional().describe("Project name to search (partial match)"),
        clear: z.boolean().optional().describe("Clear the active project binding"),
      },
      async ({ projectId, name, clear }) => {
        try {
          const userId = getMcpUserId()

          // Clear binding
          if (clear) {
            const success = await setActiveProject(null)
            return mcpResponse({ cleared: success })
          }

          // Resolve project by ID or name
          let resolvedId = projectId
          if (!resolvedId && name) {
            // Search by name (partial match) - includes shared projects
            const results = await sql`
              SELECT DISTINCT p.id, p.name,
                     CASE WHEN p.user_id = ${userId} THEN 'owner' ELSE pc.role END as role
              FROM projects p
              LEFT JOIN project_collaborators pc ON p.id = pc.project_id AND pc.user_id = ${userId}
                AND pc.removed_at IS NULL AND pc.accepted_at IS NOT NULL
              WHERE (p.user_id = ${userId} OR pc.id IS NOT NULL)
                AND p.name ILIKE ${"%" + name + "%"}
                AND p.deleted_at IS NULL
              LIMIT 5
            `
            if (results.length === 0) {
              return mcpError(`No project found matching "${name}"`)
            }
            if (results.length > 1) {
              return mcpResponse({
                error: "Multiple matches",
                matches: results.map((p: Record<string, unknown>) => ({ id: p.id, name: p.name, role: p.role })),
                hint: "Use projectId to specify exact project"
              })
            }
            resolvedId = results[0].id as string
          }

          if (!resolvedId) {
            return mcpError("Provide projectId or name to set active project")
          }

          // Verify access (owner or collaborator) and set active
          const access = await verifyMcpProjectAccess(resolvedId)
          if (!access.hasAccess) return mcpError("Project not found or access denied")

          const success = await setActiveProject(resolvedId)
          if (!success) return mcpError("Failed to set active project")

          // Get project info to return
          const [project] = await sql`
            SELECT id, name, current_phase, status FROM projects WHERE id = ${resolvedId}
          `

          return mcpResponse({
            active: true,
            project: { id: project.id, name: project.name, phase: project.current_phase },
            access: { role: access.role, canWrite: access.canWrite }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Get active project
    // ==========================================
    server.tool(
      "get_active_project",
      "Get the currently active project for this API key. Returns null if no project is set.",
      {},
      async () => {
        try {
          const activeId = getActiveProjectId()

          if (!activeId) {
            return mcpResponse({ active: null, hint: "Use set_active_project to set one" })
          }

          // Verify access and get role
          const access = await verifyMcpProjectAccess(activeId)
          if (!access.hasAccess) {
            return mcpResponse({ active: null, hint: "Active project was deleted or access revoked" })
          }

          const [project] = await sql`
            SELECT id, name, current_phase, status, github_repo_url, workspace_path
            FROM projects
            WHERE id = ${activeId}
          `

          if (!project) {
            return mcpResponse({ active: null, hint: "Active project was deleted" })
          }

          return mcpResponse({
            active: {
              id: project.id,
              name: project.name,
              phase: project.current_phase,
              status: project.status,
              git_remote: project.github_repo_url,
              workspace_path: project.workspace_path
            },
            access: { role: access.role, canWrite: access.canWrite }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Register workspace (binds git remote or path to project)
    // ==========================================
    server.tool(
      "register_workspace",
      "Register a git remote URL or workspace path to identify this project automatically. Also sets as active project.",
      {
        projectId: z.string().optional().describe("Project ID to bind (omit to auto-detect from git_remote/workspace_path)"),
        git_remote: z.string().optional().describe("Git remote URL (e.g., git@github.com:user/repo.git)"),
        workspace_path: z.string().optional().describe("Absolute path to workspace directory"),
      },
      async ({ projectId, git_remote, workspace_path }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (!git_remote && !workspace_path && !projectId) {
            return mcpError("Provide at least git_remote, workspace_path, or projectId")
          }

          // Resolve project ID
          let resolvedId = projectId

          // If no projectId, try to find existing project by identifiers
          if (!resolvedId && git_remote) {
            resolvedId = await findProjectByGitRemote(git_remote) || undefined
          }
          if (!resolvedId && workspace_path) {
            resolvedId = await findProjectByWorkspacePath(workspace_path) || undefined
          }

          if (!resolvedId) {
            return mcpResponse({
              found: false,
              hint: "No matching project found. Use list_projects to find your project and pass projectId explicitly."
            })
          }

          // Verify ownership
          const isOwner = await verifyMcpProjectOwnership(resolvedId)
          if (!isOwner) return mcpError("Project not found or access denied")

          // Update workspace identifiers
          const updated = await updateProjectWorkspace(resolvedId, {
            gitRemote: git_remote,
            workspacePath: workspace_path
          })

          if (!updated) return mcpError("Failed to update workspace binding")

          // Set as active project
          await setActiveProject(resolvedId)

          // Get updated project info
          const [project] = await sql`
            SELECT id, name, github_repo_url, workspace_path FROM projects WHERE id = ${resolvedId}
          `

          return mcpResponse({
            registered: true,
            active: true,
            project: {
              id: project.id,
              name: project.name,
              git_remote: project.github_repo_url,
              workspace_path: project.workspace_path
            }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Resolve workspace (find matching project, don't persist)
    // ==========================================
    server.tool(
      "resolve_workspace",
      "Find which project matches a git remote or workspace path (read-only, does not set active project).",
      {
        git_remote: z.string().optional().describe("Git remote URL to look up"),
        workspace_path: z.string().optional().describe("Workspace path to look up"),
      },
      async ({ git_remote, workspace_path }) => {
        try {
          const userId = getMcpUserId()

          if (!git_remote && !workspace_path) {
            return mcpError("Provide git_remote or workspace_path to search")
          }

          // Try to find by git remote first (higher priority)
          let projectId: string | null = null
          let matchedBy: string | null = null

          if (git_remote) {
            projectId = await findProjectByGitRemote(git_remote)
            if (projectId) matchedBy = "git_remote"
          }

          if (!projectId && workspace_path) {
            projectId = await findProjectByWorkspacePath(workspace_path)
            if (projectId) matchedBy = "workspace_path"
          }

          if (!projectId) {
            return mcpResponse({
              found: false,
              searched: { git_remote, workspace_path },
              hint: "No project matches. Use register_workspace with explicit projectId to bind."
            })
          }

          // Get project details
          const [project] = await sql`
            SELECT id, name, current_phase, status, github_repo_url, workspace_path
            FROM projects
            WHERE id = ${projectId} AND user_id = ${userId}
          `

          if (!project) {
            return mcpResponse({ found: false, hint: "Project was deleted" })
          }

          return mcpResponse({
            found: true,
            matched_by: matchedBy,
            project: {
              id: project.id,
              name: project.name,
              phase: project.current_phase,
              status: project.status,
              git_remote: project.github_repo_url,
              workspace_path: project.workspace_path
            }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // TODO LIST TOOLS
    // ==========================================

    // ==========================================
    // Tool: List todos
    // ==========================================
    server.tool(
      "list_todos",
      "List your personal todos with optional filters. Supports view modes: today, upcoming, all, completed.",
      {
        view: z.enum(["today", "upcoming", "all", "completed"]).optional().describe("View filter (default: all)"),
        projectId: z.string().optional().describe("Filter by linked project"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional().describe("Filter by priority"),
        search: z.string().optional().describe("Search in title/description"),
        brief: z.boolean().optional().describe("Return minimal fields only"),
        full: z.boolean().optional().describe("Return each description whole. Without it descriptions are cut at 150 characters (descriptionTruncated says so): read them whole before rewriting one with update_todo"),
        limit: z.number().optional().describe(`Max results (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
        offset: z.number().optional().describe("Skip N results for pagination"),
      },
      async ({ view = "all", projectId, priority, search, brief, full, limit, offset }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)
          const actualOffset = offset || 0

          // Build WHERE conditions based on filters
          let viewCondition = ""
          switch (view) {
            case "today":
              viewCondition = "AND due_date::date = CURRENT_DATE"
              break
            case "upcoming":
              viewCondition = "AND due_date > CURRENT_DATE AND due_date <= CURRENT_DATE + INTERVAL '7 days'"
              break
            case "completed":
              viewCondition = "AND status = 'completed'"
              break
            // 'all' has no additional condition
          }

          // Query todos with dynamic conditions
          const todos = await sql`
            SELECT t.id, t.title, t.description, t.status, t.priority,
                   t.due_date, t.completed_at, t.order_index, t.created_at,
                   t.project_id, p.name as project_name
            FROM todos t
            LEFT JOIN projects p ON t.project_id = p.id
            WHERE t.user_id = ${userId}
              AND t.deleted_at IS NULL
              ${view === "today" ? sql`AND t.due_date::date = CURRENT_DATE` : sql``}
              ${view === "upcoming" ? sql`AND t.due_date > CURRENT_DATE AND t.due_date <= CURRENT_DATE + INTERVAL '7 days'` : sql``}
              ${view === "completed" ? sql`AND t.status = 'completed'` : sql``}
              ${projectId ? sql`AND t.project_id = ${projectId}` : sql``}
              ${priority ? sql`AND t.priority = ${priority}` : sql``}
              ${search ? sql`AND (t.title ILIKE ${"%" + search + "%"} OR t.description ILIKE ${"%" + search + "%"})` : sql``}
            ORDER BY
              CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END,
              t.order_index ASC,
              t.created_at DESC
            LIMIT ${actualLimit} OFFSET ${actualOffset}
          `

          // Get total count
          const [{ count }] = await sql`
            SELECT COUNT(*)::int as count
            FROM todos t
            WHERE t.user_id = ${userId}
              AND t.deleted_at IS NULL
              ${view === "today" ? sql`AND t.due_date::date = CURRENT_DATE` : sql``}
              ${view === "upcoming" ? sql`AND t.due_date > CURRENT_DATE AND t.due_date <= CURRENT_DATE + INTERVAL '7 days'` : sql``}
              ${view === "completed" ? sql`AND t.status = 'completed'` : sql``}
              ${projectId ? sql`AND t.project_id = ${projectId}` : sql``}
              ${priority ? sql`AND t.priority = ${priority}` : sql``}
              ${search ? sql`AND (t.title ILIKE ${"%" + search + "%"} OR t.description ILIKE ${"%" + search + "%"})` : sql``}
          `

          const data = brief
            ? todos.map((t: Record<string, unknown>) => ({
                id: t.id,
                title: truncate(t.title as string, 60),
                status: t.status,
                priority: t.priority,
                due: t.due_date,
                project: t.project_name || null
              }))
            : todos.map((t: Record<string, unknown>) => ({
                id: t.id,
                title: t.title,
                // Cut for a short list, and said so: an agent that wrote the cut text back destroyed the rest (card 93710050).
                description: full ? t.description : truncate(t.description as string, 150),
                ...(!full && String(t.description || "").length > 150
                  ? { descriptionTruncated: true, descriptionLength: String(t.description).length }
                  : {}),
                status: t.status,
                priority: t.priority,
                due_date: t.due_date,
                completed_at: t.completed_at,
                project: t.project_id ? { id: t.project_id, name: t.project_name } : null,
                created_at: t.created_at
              }))

          return mcpResponse({
            todos: data,
            view,
            pagination: { total: count, limit: actualLimit, offset: actualOffset }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create todo
    // ==========================================
    server.tool(
      "create_todo",
      "Personal todo. Use for items that are NOT project plan work: owner-only actions (rotate a credential, flip a dashboard setting, cancel a subscription), things waiting on another person, and cross-domain links to an idea or transaction. If the item is work on a project, call create_task instead — only project steps appear on the Kanban, Gantt, Roadmap and progress. If the item is a choice to be made, call create_decision.",
      {
        title: z.string().describe("Todo title"),
        description: z.string().optional().describe("Todo description"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional().describe("Priority level (default: medium)"),
        dueDate: z.string().optional().describe("Due date (ISO 8601 format)"),
        projectId: z.string().optional().describe("Link to a project. NOTE: a project link does NOT make this appear in the project's task views — use create_task for that. Link a todo to a project only when it is a project-adjacent personal/owner item."),
        rationale: z.string().optional().describe("Why this exists: recorded as why.rationale in its 5W+H envelope (the agent contract asks for one on every create)"),
      },
      async ({ title, description, priority = "medium", dueDate, projectId, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // If linking to project, verify access
          if (projectId) {
            const access = await verifyMcpProjectAccess(projectId)
            if (!access.hasAccess) return mcpError("Project not found or access denied")
            const bindingError = mcpWriteBindingError(projectId)
            if (bindingError) return mcpError(bindingError)
            if (!access.canWrite) return mcpError("You have read-only access to this project.")
          }

          // Get max order_index for user's todos
          const [{ maxOrder }] = await sql`
            SELECT COALESCE(MAX(order_index), -1)::int as "maxOrder"
            FROM todos
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          const [todo] = await sql`
            INSERT INTO todos (user_id, project_id, title, description, priority, due_date, order_index)
            VALUES (${userId}, ${projectId || null}, ${title}, ${description || null}, ${priority}, ${dueDate || null}, ${maxOrder + 1})
            RETURNING id, title, status, priority, due_date
          `
          // Program 1 F1 (card cfc3cf90): every create carries its 5W+H envelope, with the rationale the agent gave.
          if (todo?.id) await stampEnvelope("todos", todo.id, { type: "todo", title: title, summary: description, rationale, userId: userId, projectId: projectId })

          return mcpResponse({
            created: true,
            id: todo.id,
            title: todo.title,
            priority: todo.priority,
            due: todo.due_date,
            // A project-linked todo is invisible to every project view — the
            // Overview KPIs, Kanban, Gantt and Roadmap all read project_steps.
            // Say so at the write, not after someone notices "Tasks done 0/0".
            ...(projectId
              ? {
                  warning:
                    "This todo is linked to a project but will NOT appear in that project's task views or progress — those read project steps. Use create_task for project work.",
                  next_actions: [
                    "If this is project plan work, create it with create_task instead and delete this todo.",
                    "If this is a choice to be made, record it with create_decision instead.",
                    "If this is genuinely an owner-only or waiting-on-someone item, leave it as a todo — that is what todos are for.",
                  ],
                }
              : {}),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update todo
    // ==========================================
    server.tool(
      "update_todo",
      "Update an existing todo.",
      {
        todoId: z.string().describe("Todo ID to update"),
        title: z.string().optional().describe("New title"),
        description: z.string().optional().describe("Replaces the whole description. To add to it, use appendDescription"),
        appendDescription: z.string().optional().describe("Added to the end of the description, on a new paragraph; the rest is kept"),
        status: z.enum(["pending", "in_progress", "completed"]).optional().describe("New status"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional().describe("New priority"),
        dueDate: z.string().nullable().optional().describe("New due date (null to clear)"),
        projectId: z.string().nullable().optional().describe("Link to project (null to unlink)"),
      },
      async ({ todoId, title, description, appendDescription, status, priority, dueDate, projectId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify ownership
          const [existing] = await sql`
            SELECT id, project_id, description FROM todos WHERE id = ${todoId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Todo not found or access denied")
          if (description !== undefined && appendDescription !== undefined) {
            return mcpError("Send description (replace) or appendDescription (add), not both")
          }
          // The cut text list_todos returns, written back, would destroy the rest of the description (card 93710050).
          const stored = String(existing.description || "")
          const sent = description === undefined ? null : description.replace(/(…|\.\.\.)\s*$/, "")
          if (sent !== null && sent.length < stored.length && stored.startsWith(sent) && /(…|\.\.\.)\s*$/.test(description!)) {
            return mcpError(`That description is the shortened text from list_todos (${sent.length} of ${stored.length} characters). Read it whole with list_todos({ full: true }), or add to it with appendDescription.`)
          }
          if (appendDescription !== undefined) description = stored ? `${stored}\n\n${appendDescription}` : appendDescription

          // A todo already linked to a project is project content: a viewer may not edit or unlink it.
          const existingRoleError = await rowProjectWriteError(existing.project_id)
          if (existingRoleError) return mcpError(existingRoleError)

          // If linking to project, verify access
          if (projectId !== undefined && projectId !== null) {
            const access = await verifyMcpProjectAccess(projectId)
            if (!access.hasAccess) return mcpError("Project not found or access denied")
            const bindingError = mcpWriteBindingError(projectId)
            if (bindingError) return mcpError(bindingError)
            if (!access.canWrite) return mcpError("You have read-only access to this project.")
          }

          // Build update fields
          const updates: Record<string, unknown> = {}
          if (title !== undefined) updates.title = title
          if (description !== undefined) updates.description = description
          if (status !== undefined) updates.status = status
          if (priority !== undefined) updates.priority = priority
          if (dueDate !== undefined) updates.due_date = dueDate
          if (projectId !== undefined) updates.project_id = projectId

          if (Object.keys(updates).length === 0) {
            return mcpError("No fields to update")
          }

          // Perform update (manual query building for dynamic fields)
          const [updated] = await sql`
            UPDATE todos
            SET
              title = COALESCE(${title ?? null}, title),
              description = CASE WHEN ${description !== undefined} THEN ${description ?? null} ELSE description END,
              status = COALESCE(${status ?? null}, status),
              priority = COALESCE(${priority ?? null}, priority),
              due_date = CASE WHEN ${dueDate !== undefined} THEN ${dueDate ?? null} ELSE due_date END,
              project_id = CASE WHEN ${projectId !== undefined} THEN ${projectId ?? null} ELSE project_id END,
              updated_at = NOW()
            WHERE id = ${todoId}
            RETURNING id, title, status, priority, due_date
          `

          return mcpResponse({
            updated: true,
            id: updated.id,
            title: updated.title,
            status: updated.status,
            priority: updated.priority,
            due: updated.due_date
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Toggle todo
    // ==========================================
    server.tool(
      "toggle_todo",
      "Quick toggle a todo between pending and completed status.",
      {
        todoId: z.string().describe("Todo ID to toggle"),
      },
      async ({ todoId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify ownership and get current status
          const [existing] = await sql`
            SELECT id, status FROM todos WHERE id = ${todoId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Todo not found or access denied")

          const newStatus = existing.status === "completed" ? "pending" : "completed"

          const [updated] = await sql`
            UPDATE todos
            SET status = ${newStatus}, updated_at = NOW()
            WHERE id = ${todoId}
            RETURNING id, title, status
          `

          return mcpResponse({
            toggled: true,
            id: updated.id,
            title: truncate(updated.title as string, 60),
            status: updated.status
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Delete todo
    // ==========================================
    server.tool(
      "delete_todo",
      "Delete a todo (soft delete).",
      {
        todoId: z.string().describe("Todo ID to delete"),
      },
      async ({ todoId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify ownership
          const [existing] = await sql`
            SELECT id, title FROM todos WHERE id = ${todoId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Todo not found or access denied")

          await sql`
            UPDATE todos
            SET deleted_at = NOW(), updated_at = NOW()
            WHERE id = ${todoId}
          `

          return mcpResponse({
            deleted: true,
            id: todoId,
            title: truncate(existing.title as string, 60)
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Reorder todos
    // ==========================================
    server.tool(
      "reorder_todos",
      "Update the order of multiple todos (for drag-drop reordering).",
      {
        items: z.array(z.object({
          id: z.string().describe("Todo ID"),
          orderIndex: z.number().describe("New order index"),
        })).describe("Array of {id, orderIndex} pairs"),
      },
      async ({ items }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify all todos belong to user
          const todoIds = items.map(i => i.id)
          const existing = await sql`
            SELECT id FROM todos WHERE id = ANY(${todoIds}) AND user_id = ${userId} AND deleted_at IS NULL
          `

          if (existing.length !== items.length) {
            return mcpError("Some todos not found or access denied")
          }

          // Update each todo's order_index
          for (const item of items) {
            await sql`
              UPDATE todos SET order_index = ${item.orderIndex}, updated_at = NOW()
              WHERE id = ${item.id}
            `
          }

          return mcpResponse({
            reordered: true,
            count: items.length
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // IDEAS MODULE TOOLS
    // ==========================================

    // ==========================================
    // Tool: List ideas
    // ==========================================
    server.tool(
      "list_ideas",
      "List your ideas with optional filters. Ideas are brainstorming items that can be promoted to projects.",
      {
        lifecycle: z.enum(["seed", "exploring", "refined", "promoted", "archived"]).optional().describe("Filter by lifecycle stage"),
        category: z.string().optional().describe("Filter by category"),
        search: z.string().optional().describe("Search in title/description"),
        includeArchived: z.boolean().optional().describe("Include archived ideas (default: false)"),
        brief: z.boolean().optional().describe("Return minimal fields only"),
        limit: z.number().optional().describe(`Max results (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
        offset: z.number().optional().describe("Skip N results for pagination"),
      },
      async ({ lifecycle, category, search, includeArchived, brief, limit, offset }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)
          const actualOffset = offset || 0

          const ideas = await sql`
            SELECT
              i.id, i.title, i.description, i.category, i.tags, i.lifecycle, i.visibility,
              i.promoted_to_project_id, i.created_at, i.updated_at,
              p.name as project_name,
              (SELECT COUNT(*) FROM idea_facets f WHERE f.idea_id = i.id) as facet_count,
              (SELECT COUNT(*) FROM idea_branches b WHERE b.idea_id = i.id) as branch_count
            FROM ideas i
            LEFT JOIN projects p ON i.promoted_to_project_id = p.id
            WHERE i.user_id = ${userId}
              AND i.deleted_at IS NULL
              ${!includeArchived ? sql`AND i.lifecycle != 'archived'` : sql``}
              ${lifecycle ? sql`AND i.lifecycle = ${lifecycle}` : sql``}
              ${category ? sql`AND i.category = ${category}` : sql``}
              ${search ? sql`AND (i.title ILIKE ${'%' + search + '%'} OR i.description ILIKE ${'%' + search + '%'})` : sql``}
            ORDER BY i.updated_at DESC
            LIMIT ${actualLimit} OFFSET ${actualOffset}
          `

          const [{ count }] = await sql`
            SELECT COUNT(*)::int as count FROM ideas
            WHERE user_id = ${userId} AND deleted_at IS NULL
              ${!includeArchived ? sql`AND lifecycle != 'archived'` : sql``}
              ${lifecycle ? sql`AND lifecycle = ${lifecycle}` : sql``}
              ${category ? sql`AND category = ${category}` : sql``}
              ${search ? sql`AND (title ILIKE ${'%' + search + '%'} OR description ILIKE ${'%' + search + '%'})` : sql``}
          `

          const data = brief
            ? ideas.map((i: Record<string, unknown>) => ({
                id: i.id,
                title: truncate(i.title as string, 60),
                lifecycle: i.lifecycle,
                category: i.category,
                facets: parseInt(i.facet_count as string || '0')
              }))
            : ideas.map((i: Record<string, unknown>) => ({
                id: i.id,
                title: i.title,
                description: truncate(i.description as string, 150),
                category: i.category,
                tags: i.tags,
                lifecycle: i.lifecycle,
                visibility: i.visibility,
                promotedTo: i.promoted_to_project_id ? { id: i.promoted_to_project_id, name: i.project_name } : null,
                facetCount: parseInt(i.facet_count as string || '0'),
                branchCount: parseInt(i.branch_count as string || '0'),
                created_at: i.created_at
              }))

          return mcpResponse({
            ideas: data,
            pagination: { total: count, limit: actualLimit, offset: actualOffset }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create idea
    // ==========================================
    server.tool(
      "create_idea",
      "Create a new idea for brainstorming. Ideas start in 'seed' lifecycle and can be promoted to projects.",
      {
        title: z.string().describe("Idea title"),
        description: z.string().optional().describe("Idea description"),
        category: z.string().optional().describe("Category (e.g., 'product', 'feature', 'business')"),
        tags: z.array(z.string()).optional().describe("Tags for organization"),
        rationale: z.string().optional().describe("Why this exists: recorded as why.rationale in its 5W+H envelope (the agent contract asks for one on every create)"),
      },
      async ({ title, description, category, tags, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const [idea] = await sql`
            INSERT INTO ideas (user_id, title, description, category, tags, lifecycle, visibility)
            VALUES (${userId}, ${title}, ${description || null}, ${category || null}, ${tags || []}, 'seed', 'private')
            RETURNING id, title, lifecycle
          `
          // Program 1 F1 (card cfc3cf90): every create carries its 5W+H envelope, with the rationale the agent gave.
          if (idea?.id) await stampEnvelope("ideas", idea.id, { type: "idea", title: title, summary: description, rationale, userId: userId, projectId: null })

          // Create default main branch
          await sql`
            INSERT INTO idea_branches (idea_id, name, is_main, is_active, created_by)
            VALUES (${idea.id}, 'main', true, true, ${userId})
          `

          return mcpResponse({
            created: true,
            id: idea.id,
            title: idea.title,
            lifecycle: idea.lifecycle
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Get idea details
    // ==========================================
    server.tool(
      "get_idea",
      "Get detailed information about a specific idea including facets and branches.",
      {
        ideaId: z.string().describe("Idea ID"),
        includeFacets: z.boolean().optional().describe("Include facets data (default: true)"),
      },
      async ({ ideaId, includeFacets = true }) => {
        try {
          const userId = getMcpUserId()

          const [idea] = await sql`
            SELECT i.*, p.name as project_name
            FROM ideas i
            LEFT JOIN projects p ON i.promoted_to_project_id = p.id
            WHERE i.id = ${ideaId} AND i.user_id = ${userId} AND i.deleted_at IS NULL
          `

          if (!idea) return mcpError("Idea not found or access denied")

          let facets: Record<string, unknown>[] = []
          if (includeFacets) {
            facets = await sql`
              SELECT id, facet_type, name, data, order_index
              FROM idea_facets
              WHERE idea_id = ${ideaId}
              ORDER BY order_index
            `
          }

          const branches = await sql`
            SELECT id, name, is_main, is_active
            FROM idea_branches
            WHERE idea_id = ${ideaId}
            ORDER BY is_main DESC, created_at ASC
          `

          return mcpResponse({
            idea: {
              id: idea.id,
              title: idea.title,
              description: idea.description,
              category: idea.category,
              tags: idea.tags,
              lifecycle: idea.lifecycle,
              visibility: idea.visibility,
              promotedTo: idea.promoted_to_project_id ? { id: idea.promoted_to_project_id, name: idea.project_name } : null,
              created_at: idea.created_at
            },
            branches: branches.map((b: Record<string, unknown>) => ({ id: b.id, name: b.name, isMain: b.is_main, isActive: b.is_active })),
            facets: facets.map((f: Record<string, unknown>) => ({
              id: f.id,
              type: f.facet_type,
              name: f.name,
              data: f.data
            }))
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update idea
    // ==========================================
    server.tool(
      "update_idea",
      "Update an existing idea.",
      {
        ideaId: z.string().describe("Idea ID to update"),
        title: z.string().optional().describe("New title"),
        description: z.string().optional().describe("New description"),
        category: z.string().optional().describe("New category"),
        tags: z.array(z.string()).optional().describe("New tags"),
        lifecycle: z.enum(["seed", "exploring", "refined", "archived"]).optional().describe("New lifecycle stage"),
      },
      async ({ ideaId, title, description, category, tags, lifecycle }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify ownership
          const [existing] = await sql`
            SELECT id FROM ideas WHERE id = ${ideaId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!existing) return mcpError("Idea not found or access denied")

          const [updated] = await sql`
            UPDATE ideas
            SET
              title = COALESCE(${title ?? null}, title),
              description = CASE WHEN ${description !== undefined} THEN ${description ?? null} ELSE description END,
              category = CASE WHEN ${category !== undefined} THEN ${category ?? null} ELSE category END,
              tags = COALESCE(${tags ?? null}, tags),
              lifecycle = COALESCE(${lifecycle ?? null}, lifecycle),
              updated_at = NOW()
            WHERE id = ${ideaId}
            RETURNING id, title, lifecycle
          `

          return mcpResponse({
            updated: true,
            id: updated.id,
            title: updated.title,
            lifecycle: updated.lifecycle
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Add facet to idea
    // ==========================================
    server.tool(
      "add_idea_facet",
      "Add a facet (analysis module) to an idea. Facets include pros/cons, timeline, market research, etc.",
      {
        ideaId: z.string().describe("Idea ID"),
        facetType: z.enum(["pros_cons", "timeline", "market_research", "technical_specs", "financials", "dependencies", "risks", "alternatives", "custom"]).describe("Type of facet"),
        name: z.string().optional().describe("Custom name for the facet"),
        data: z.record(z.string(), z.unknown()).describe("Facet data (structure depends on facet type)"),
      },
      async ({ ideaId, facetType, name, data }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify ownership
          const [idea] = await sql`
            SELECT id FROM ideas WHERE id = ${ideaId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!idea) return mcpError("Idea not found or access denied")

          // Get max order_index
          const [{ maxOrder }] = await sql`
            SELECT COALESCE(MAX(order_index), -1)::int as "maxOrder"
            FROM idea_facets WHERE idea_id = ${ideaId}
          `

          const [facet] = await sql`
            INSERT INTO idea_facets (idea_id, facet_type, name, data, order_index)
            VALUES (${ideaId}, ${facetType}, ${name || null}, ${JSON.stringify(data)}, ${maxOrder + 1})
            RETURNING id, facet_type, name
          `

          return mcpResponse({
            created: true,
            id: facet.id,
            type: facet.facet_type,
            name: facet.name
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Promote idea to project
    // ==========================================
    server.tool(
      "promote_idea",
      "Promote an idea to become a full project. This creates a new project linked to the idea.",
      {
        ideaId: z.string().describe("Idea ID to promote"),
        projectName: z.string().optional().describe("Project name (defaults to idea title)"),
        projectDescription: z.string().optional().describe("Project description (defaults to idea description)"),
      },
      async ({ ideaId, projectName, projectDescription }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Get idea
          const [idea] = await sql`
            SELECT * FROM ideas WHERE id = ${ideaId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!idea) return mcpError("Idea not found or access denied")
          if (idea.promoted_to_project_id) return mcpError("Idea already promoted to a project")

          // Create project
          const [project] = await sql`
            INSERT INTO projects (name, description, status, priority, current_phase, user_id)
            VALUES (
              ${projectName || idea.title},
              ${projectDescription || idea.description || 'Promoted from idea'},
              'planning', 'medium', 'ideation', ${userId}
            )
            RETURNING id, name, status
          `

          // Update idea with project link
          await sql`
            UPDATE ideas
            SET promoted_to_project_id = ${project.id}, lifecycle = 'promoted', promoted_at = NOW(), updated_at = NOW()
            WHERE id = ${ideaId}
          `

          // Create initial phase
          await sql`
            INSERT INTO project_phases (project_id, phase_name, status, description)
            VALUES (${project.id}, 'ideation', 'active', 'Promoted from idea')
          `

          return mcpResponse({
            promoted: true,
            idea: { id: ideaId, title: idea.title },
            project: { id: project.id, name: project.name }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // MEMORY 5W+H MODULE TOOLS
    // ==========================================

    // ==========================================
    // Tool: List decisions (WHY layer)
    // ==========================================
    server.tool(
      "list_decisions",
      "List decision episodes from the WHY memory layer. Decisions track reasoning, alternatives, and lessons learned.",
      {
        projectId: z.string().optional().describe("Filter by project"),
        ideaId: z.string().optional().describe("Filter by idea"),
        status: z.enum(["active", "resolved", "revisit", "deprecated"]).optional().describe("Filter by status"),
        domain: z.string().optional().describe("Filter by domain (e.g., 'architecture', 'business')"),
        search: z.string().optional().describe("Search in title/summary"),
        brief: z.boolean().optional().describe("Return minimal fields"),
        limit: z.number().optional().describe("Max results"),
      },
      async ({ projectId, ideaId, status, domain, search, brief, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)

          const decisions = await sql`
            SELECT
              d.id, d.title, d.status, d.summary, d.tags, d.domains, d.project_id, d.idea_id,
              d.created_at, d.updated_at,
              COUNT(DISTINCT n.id) as node_count,
              COUNT(DISTINCT a.id) as attempt_count
            FROM mlp_why_decisions d
            LEFT JOIN mlp_why_nodes n ON n.episode_id = d.id
            LEFT JOIN mlp_why_attempts a ON a.episode_id = d.id
            WHERE d.user_id = ${userId}
              ${projectId ? sql`AND d.project_id = ${projectId}` : sql``}
              ${ideaId ? sql`AND d.idea_id = ${ideaId}` : sql``}
              ${status ? sql`AND d.status = ${status}` : sql``}
              ${domain ? sql`AND ${domain} = ANY(d.domains)` : sql``}
              ${search ? sql`AND (d.title ILIKE ${'%' + search + '%'} OR d.summary ILIKE ${'%' + search + '%'})` : sql``}
            GROUP BY d.id
            ORDER BY d.updated_at DESC
            LIMIT ${actualLimit}
          `

          const data = brief
            ? decisions.map((d: Record<string, unknown>) => ({
                id: d.id,
                title: truncate(d.title as string, 60),
                status: d.status,
                domains: d.domains
              }))
            : decisions.map((d: Record<string, unknown>) => ({
                id: d.id,
                title: d.title,
                summary: truncate(d.summary as string, 200),
                status: d.status,
                tags: d.tags,
                domains: d.domains,
                projectId: d.project_id,
                ideaId: d.idea_id,
                nodeCount: parseInt(d.node_count as string || '0'),
                attemptCount: parseInt(d.attempt_count as string || '0')
              }))

          return mcpResponse({ decisions: data, count: decisions.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create decision
    // ==========================================
    server.tool(
      "create_decision",
      "Create a new decision episode to track reasoning and alternatives.",
      {
        title: z.string().describe("Decision title"),
        projectId: z.string().optional().describe("Link to project"),
        ideaId: z.string().optional().describe("Link to idea"),
        summary: z.string().optional().describe("Decision summary"),
        tags: z.array(z.string()).optional().describe("Tags"),
        domains: z.array(z.string()).optional().describe("Domains (e.g., 'architecture', 'business')"),
        businessDrivers: z.array(z.string()).optional().describe("Business drivers"),
        technicalConstraints: z.array(z.string()).optional().describe("Technical constraints"),
        rationale: z.string().optional().describe("Why this exists: recorded as why.rationale in its 5W+H envelope (the agent contract asks for one on every create)"),
      },
      async ({ title, projectId, ideaId, summary, tags, domains, businessDrivers, technicalConstraints, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify project access if specified
          if (projectId) {
            const access = await verifyMcpProjectAccess(projectId)
            if (!access.hasAccess) return mcpError("Project not found or access denied")
            const bindingError = mcpWriteBindingError(projectId)
            if (bindingError) return mcpError(bindingError)
            if (!access.canWrite) return mcpError("You have read-only access to this project.")
          }

          const [decision] = await sql`
            INSERT INTO mlp_why_decisions (
              user_id, project_id, idea_id, title, summary, tags, domains,
              business_drivers, technical_constraints
            )
            VALUES (
              ${userId}, ${projectId || null}, ${ideaId || null}, ${title}, ${summary || null},
              ${tags || []}, ${domains || []}, ${businessDrivers || []}, ${technicalConstraints || []}
            )
            RETURNING id, title, status
          `
          // Program 1 F1 (card cfc3cf90): every create carries its 5W+H envelope, with the rationale the agent gave.
          if (decision?.id) await stampEnvelope("mlp_why_decisions", decision.id, { type: "decision", title: title, summary: summary, rationale, userId: userId, projectId: projectId })

          return mcpResponse({
            created: true,
            id: decision.id,
            title: decision.title,
            status: decision.status
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Add decision node
    // ==========================================
    server.tool(
      "add_decision_node",
      "Add a reasoning node to a decision episode. Nodes capture reasoning steps and alternatives.",
      {
        decisionId: z.string().describe("Decision episode ID"),
        reasoning: z.string().describe("The reasoning or decision point"),
        alternatives: z.array(z.object({
          name: z.string(),
          pros: z.array(z.string()),
          cons: z.array(z.string())
        })).optional().describe("Alternatives considered"),
        constraints: z.array(z.string()).optional().describe("Constraints that influenced this decision"),
        confidenceLevel: z.number().min(0).max(100).optional().describe("Confidence level (0-100)"),
      },
      async ({ decisionId, reasoning, alternatives, constraints, confidenceLevel }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify decision ownership
          const [decision] = await sql`
            SELECT id, project_id FROM mlp_why_decisions WHERE id = ${decisionId} AND user_id = ${userId}
          `
          if (!decision) return mcpError("Decision not found or access denied")
          const roleError = await rowProjectWriteError(decision.project_id)
          if (roleError) return mcpError(roleError)

          // Get max order_index
          const [{ maxOrder }] = await sql`
            SELECT COALESCE(MAX(order_index), -1)::int as "maxOrder"
            FROM mlp_why_nodes WHERE episode_id = ${decisionId}
          `

          const [node] = await sql`
            INSERT INTO mlp_why_nodes (
              episode_id, reasoning, alternatives, constraints, confidence_level, order_index
            )
            VALUES (
              ${decisionId}, ${reasoning}, ${JSON.stringify(alternatives || [])},
              ${constraints || []}, ${confidenceLevel || null}, ${maxOrder + 1}
            )
            RETURNING id
          `

          return mcpResponse({ created: true, id: node.id, decisionId })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Record failed attempt against a legacy MLP decision episode
    // (renamed from 'record_attempt' to avoid collision with the entity-scoped
    // record_attempt that targets the attempted_solutions table further below)
    // ==========================================
    server.tool(
      "record_mlp_attempt",
      "Record a failed attempt against a legacy MLP decision episode (mlp_why_attempts table). For entity-scoped failure capture use record_attempt instead.",
      {
        decisionId: z.string().describe("Decision episode ID (mlp_why_decisions.id)"),
        problem: z.string().describe("The problem encountered"),
        approachTried: z.string().describe("What approach was tried"),
        failureMode: z.string().describe("How it failed"),
        rootCause: z.string().optional().describe("Root cause analysis"),
        lessonLearned: z.string().describe("Lesson learned from this attempt"),
        preventionStrategy: z.string().optional().describe("How to prevent this in future"),
      },
      async ({ decisionId, problem, approachTried, failureMode, rootCause, lessonLearned, preventionStrategy }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify decision ownership
          const [decision] = await sql`
            SELECT id, project_id FROM mlp_why_decisions WHERE id = ${decisionId} AND user_id = ${userId}
          `
          if (!decision) return mcpError("Decision not found or access denied")
          const roleError = await rowProjectWriteError(decision.project_id)
          if (roleError) return mcpError(roleError)

          const [attempt] = await sql`
            INSERT INTO mlp_why_attempts (
              episode_id, problem, approach_tried, failure_mode, root_cause, lesson_learned, prevention_strategy
            )
            VALUES (
              ${decisionId}, ${problem}, ${approachTried}, ${failureMode},
              ${rootCause || null}, ${lessonLearned}, ${preventionStrategy || null}
            )
            RETURNING id
          `

          return mcpResponse({ recorded: true, id: attempt.id, decisionId })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Search memory
    // ==========================================
    // Tool: search_chats — the owner's past conversations with the in-app
    // agents (ai_conversations / ai_messages). In-app agents get it only when
    // the owner turns Memory on for the message (lib/agents/registry.ts).
    server.tool(
      "search_chats",
      "Search the owner's past chat conversations for a phrase. Every word must appear in the message. Returns matching messages with the chat's title, date and a snippet. Pass excludeChatId (the current chat's id) so this conversation is skipped.",
      {
        query: z.string().min(2).describe("Words to find, e.g. \"pricing decision\""),
        excludeChatId: z.string().optional().describe("Skip this chat (the current one)"),
        limit: z.number().int().min(1).max(20).optional().describe("Max matches (default 8)"),
      },
      async ({ query, excludeChatId, limit }) => {
        try {
          const userId = getMcpUserId()
          const words = query.trim().split(/\s+/).filter((w) => w.length > 1).slice(0, 6)
          if (!words.length) return mcpError("query needs at least one word of 2+ characters")
          // ILIKE patterns; % _ and \\ in the owner's words are matched literally.
          const patterns = words.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`)
          const exclude = excludeChatId && /^[0-9a-f-]{36}$/i.test(excludeChatId) ? excludeChatId : null
          const rows = (await sql`
            SELECT m.conversation_id, c.title, m.role, m.content, m.created_at
              FROM ai_messages m
              JOIN ai_conversations c ON c.id = m.conversation_id
             WHERE c.user_id = ${userId}
               AND m.role IN ('user', 'assistant')
               AND m.content ILIKE ALL(${patterns}::text[])
               AND (${exclude}::uuid IS NULL OR m.conversation_id <> ${exclude}::uuid)
             ORDER BY m.created_at DESC
             LIMIT ${Math.min(limit ?? 8, 20)}
          `) as { conversation_id: string; title: string | null; role: string; content: string; created_at: string }[]
          const first = words[0].toLowerCase()
          return mcpResponse({
            matches: rows.map((r) => {
              const text = String(r.content ?? "")
              const i = Math.max(0, text.toLowerCase().indexOf(first))
              const from = Math.max(0, i - 100)
              return {
                chatId: r.conversation_id,
                chat: r.title || "Untitled",
                role: r.role,
                at: r.created_at,
                snippet: (from > 0 ? "…" : "") + text.slice(from, from + 260) + (from + 260 < text.length ? "…" : ""),
              }
            }),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "search_memory",
      "Search across all memory layers (decisions, lessons, milestones) using full-text search.",
      {
        query: z.string().describe("Search query"),
        layers: z.array(z.enum(["why", "when", "who"])).optional().describe("Layers to search (default: all)"),
        projectId: z.string().optional().describe("Limit to specific project"),
        limit: z.number().optional().describe("Max results per layer"),
      },
      async ({ query, layers, projectId, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || 10, 30)
          const searchLayers = layers || ["why", "when", "who"]
          const results: Record<string, unknown[]> = {}

          // Search WHY layer (decisions)
          if (searchLayers.includes("why")) {
            const decisions = await sql`
              SELECT id, title, summary, 'decision' as type
              FROM mlp_why_decisions
              WHERE user_id = ${userId}
                ${projectId ? sql`AND project_id = ${projectId}` : sql``}
                AND (title ILIKE ${'%' + query + '%'} OR summary ILIKE ${'%' + query + '%'})
              ORDER BY updated_at DESC
              LIMIT ${actualLimit}
            `
            results.decisions = decisions.map((d: Record<string, unknown>) => ({
              id: d.id,
              title: d.title,
              summary: truncate(d.summary as string, 100),
              type: d.type
            }))
          }

          // Search WHEN layer (milestones)
          if (searchLayers.includes("when")) {
            const milestones = await sql`
              SELECT id, title, description, status, 'milestone' as type
              FROM mlp_when_milestones
              WHERE user_id = ${userId}
                ${projectId ? sql`AND project_id = ${projectId}` : sql``}
                AND (title ILIKE ${'%' + query + '%'} OR description ILIKE ${'%' + query + '%'})
              ORDER BY created_at DESC
              LIMIT ${actualLimit}
            `
            results.milestones = milestones.map((m: Record<string, unknown>) => ({
              id: m.id,
              title: m.title,
              description: truncate(m.description as string, 100),
              status: m.status,
              type: m.type
            }))
          }

          // Search WHO layer (collaborators)
          if (searchLayers.includes("who")) {
            const collaborators = await sql`
              SELECT id, name, collaborator_type, expertise, 'collaborator' as type
              FROM mlp_who_collaborators
              WHERE user_id = ${userId}
                AND (name ILIKE ${'%' + query + '%'} OR ${query} = ANY(expertise))
              LIMIT ${actualLimit}
            `
            results.collaborators = collaborators.map((c: Record<string, unknown>) => ({
              id: c.id,
              name: c.name,
              type: c.collaborator_type,
              expertise: c.expertise
            }))
          }

          return mcpResponse({
            query,
            results,
            totalMatches: Object.values(results).reduce((sum, arr) => sum + arr.length, 0)
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // FINANCE MODULE TOOLS
    // ==========================================

    // ==========================================
    // Tool: Get finance summary
    // ==========================================
    server.tool(
      "get_finance_summary",
      "Get financial summary including net worth, cash flow, budgets, and upcoming bills.",
      {
        period: z.enum(["week", "month", "quarter", "year"]).optional().describe("Time period for cash flow (default: month)"),
      },
      async ({ period = "month" }) => {
        try {
          const userId = getMcpUserId()

          // Determine date range
          let startDateExpr: string
          switch (period) {
            case "week": startDateExpr = "CURRENT_DATE - INTERVAL '7 days'"; break
            case "quarter": startDateExpr = "date_trunc('quarter', CURRENT_DATE)"; break
            case "year": startDateExpr = "date_trunc('year', CURRENT_DATE)"; break
            default: startDateExpr = "date_trunc('month', CURRENT_DATE)"
          }

          // Account summary
          const [accounts] = await sql`
            SELECT
              SUM(CASE WHEN account_type NOT IN ('credit_card', 'loan') THEN current_balance ELSE 0 END) as assets,
              SUM(CASE WHEN account_type IN ('credit_card', 'loan') THEN ABS(current_balance) ELSE 0 END) as liabilities,
              COUNT(*) as account_count
            FROM finance_accounts
            WHERE user_id = ${userId} AND deleted_at IS NULL AND is_active = true
          `

          // Transaction summary
          const [transactions] = await sql`
            SELECT
              SUM(CASE WHEN transaction_type = 'income' THEN amount ELSE 0 END) as income,
              SUM(CASE WHEN transaction_type = 'expense' THEN amount ELSE 0 END) as expenses,
              COUNT(*) as count
            FROM finance_transactions
            WHERE user_id = ${userId} AND transaction_date >= ${sql.unsafe(startDateExpr)}
          `

          // Budget status
          const [budgets] = await sql`
            SELECT
              COUNT(*) as total,
              SUM(amount) as budgeted
            FROM finance_budgets
            WHERE user_id = ${userId} AND is_active = true AND deleted_at IS NULL
          `

          // Goals
          const [goals] = await sql`
            SELECT
              COUNT(*) as total,
              COUNT(*) FILTER (WHERE is_completed) as completed,
              SUM(current_amount) as saved,
              SUM(target_amount) as target
            FROM finance_goals
            WHERE user_id = ${userId} AND is_active = true AND deleted_at IS NULL
          `

          const assets = parseFloat(accounts?.assets || '0')
          const liabilities = parseFloat(accounts?.liabilities || '0')
          const income = parseFloat(transactions?.income || '0')
          const expenses = parseFloat(transactions?.expenses || '0')

          return mcpResponse({
            period,
            netWorth: {
              total: assets - liabilities,
              assets,
              liabilities,
              accounts: parseInt(accounts?.account_count || '0')
            },
            cashFlow: {
              income,
              expenses,
              net: income - expenses,
              transactions: parseInt(transactions?.count || '0')
            },
            budgets: {
              total: parseInt(budgets?.total || '0'),
              budgeted: parseFloat(budgets?.budgeted || '0')
            },
            goals: {
              total: parseInt(goals?.total || '0'),
              completed: parseInt(goals?.completed || '0'),
              saved: parseFloat(goals?.saved || '0'),
              target: parseFloat(goals?.target || '0')
            }
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List transactions
    // ==========================================
    server.tool(
      "list_transactions",
      "List financial transactions with optional filters.",
      {
        type: z.enum(["income", "expense", "transfer"]).optional().describe("Filter by type"),
        accountId: z.string().optional().describe("Filter by account"),
        categoryId: z.string().optional().describe("Filter by category"),
        startDate: z.string().optional().describe("Start date (ISO format)"),
        endDate: z.string().optional().describe("End date (ISO format)"),
        search: z.string().optional().describe("Search description/merchant"),
        brief: z.boolean().optional().describe("Return minimal fields"),
        limit: z.number().optional().describe("Max results"),
      },
      async ({ type, accountId, categoryId, startDate, endDate, search, brief, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)

          const transactions = await sql`
            SELECT t.*, a.name as account_name, c.name as category_name
            FROM finance_transactions t
            LEFT JOIN finance_accounts a ON t.account_id = a.id
            LEFT JOIN finance_categories c ON t.category_id = c.id
            WHERE t.user_id = ${userId}
              ${type ? sql`AND t.transaction_type = ${type}` : sql``}
              ${accountId ? sql`AND t.account_id = ${accountId}` : sql``}
              ${categoryId ? sql`AND t.category_id = ${categoryId}` : sql``}
              ${startDate ? sql`AND t.transaction_date >= ${startDate}` : sql``}
              ${endDate ? sql`AND t.transaction_date <= ${endDate}` : sql``}
              ${search ? sql`AND (t.description ILIKE ${'%' + search + '%'} OR t.merchant ILIKE ${'%' + search + '%'})` : sql``}
            ORDER BY t.transaction_date DESC, t.created_at DESC
            LIMIT ${actualLimit}
          `

          const data = brief
            ? transactions.map((t: Record<string, unknown>) => ({
                id: t.id,
                date: t.transaction_date,
                type: t.transaction_type,
                amount: parseFloat(t.amount as string),
                merchant: truncate(t.merchant as string, 30) || truncate(t.description as string, 30)
              }))
            : transactions.map((t: Record<string, unknown>) => ({
                id: t.id,
                date: t.transaction_date,
                type: t.transaction_type,
                amount: parseFloat(t.amount as string),
                description: t.description,
                merchant: t.merchant,
                account: t.account_name,
                category: t.category_name
              }))

          return mcpResponse({ transactions: data, count: transactions.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create transaction
    // ==========================================
    server.tool(
      "create_transaction",
      "Create a new financial transaction.",
      {
        accountId: z.string().describe("Account ID"),
        type: z.enum(["income", "expense", "transfer"]).describe("Transaction type"),
        amount: z.number().positive().describe("Amount (positive number)"),
        description: z.string().optional().describe("Description"),
        merchant: z.string().optional().describe("Merchant name"),
        categoryId: z.string().optional().describe("Category ID"),
        date: z.string().optional().describe("Transaction date (ISO format, defaults to today)"),
      },
      async ({ accountId, type, amount, description, merchant, categoryId, date }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify account ownership
          const [account] = await sql`
            SELECT id FROM finance_accounts WHERE id = ${accountId} AND user_id = ${userId} AND deleted_at IS NULL
          `
          if (!account) return mcpError("Account not found or access denied")

          const [transaction] = await sql`
            INSERT INTO finance_transactions (
              user_id, account_id, transaction_type, amount, description, merchant, category_id, transaction_date
            )
            VALUES (
              ${userId}, ${accountId}, ${type}, ${amount}, ${description || null},
              ${merchant || null}, ${categoryId || null}, ${date || sql`CURRENT_DATE`}
            )
            RETURNING id, transaction_type, amount, transaction_date
          `

          // Update account balance
          const balanceChange = type === "income" ? amount : -amount
          await sql`
            UPDATE finance_accounts
            SET current_balance = current_balance + ${balanceChange}, updated_at = NOW()
            WHERE id = ${accountId}
          `

          return mcpResponse({
            created: true,
            id: transaction.id,
            type: transaction.transaction_type,
            amount: parseFloat(transaction.amount),
            date: transaction.transaction_date
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: List accounts
    // ==========================================
    server.tool(
      "list_accounts",
      "List financial accounts.",
      {
        type: z.enum(["checking", "savings", "credit_card", "investment", "cash", "loan", "other"]).optional().describe("Filter by type"),
        brief: z.boolean().optional().describe("Return minimal fields"),
      },
      async ({ type, brief }) => {
        try {
          const userId = getMcpUserId()

          const accounts = await sql`
            SELECT * FROM finance_accounts
            WHERE user_id = ${userId} AND deleted_at IS NULL AND is_active = true
              ${type ? sql`AND account_type = ${type}` : sql``}
            ORDER BY account_type, name
          `

          const data = brief
            ? accounts.map((a: Record<string, unknown>) => ({
                id: a.id,
                name: a.name,
                type: a.account_type,
                balance: parseFloat(a.current_balance as string)
              }))
            : accounts.map((a: Record<string, unknown>) => ({
                id: a.id,
                name: a.name,
                type: a.account_type,
                institution: a.institution,
                balance: parseFloat(a.current_balance as string),
                currency: a.currency,
                lastSync: a.last_synced_at
              }))

          return mcpResponse({ accounts: data, count: accounts.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // CALENDAR MODULE TOOLS
    // ==========================================

    // ==========================================
    // Tool: Get agenda
    // ==========================================
    server.tool(
      "get_agenda",
      "Get calendar agenda for a date range. Combines events, todos with due dates, and milestones.",
      {
        startDate: z.string().optional().describe("Start date (ISO format, defaults to today)"),
        endDate: z.string().optional().describe("End date (ISO format, defaults to +7 days)"),
        includeTodos: z.boolean().optional().describe("Include todos with due dates (default: true)"),
        includeMilestones: z.boolean().optional().describe("Include project milestones (default: true)"),
      },
      async ({ startDate, endDate, includeTodos = true, includeMilestones = true }) => {
        try {
          const userId = getMcpUserId()

          // Get calendar events
          const events = await sql`
            SELECT e.*, c.name as category_name, c.color as category_color
            FROM calendar_events e
            LEFT JOIN calendar_categories c ON e.category_id = c.id
            WHERE e.user_id = ${userId}
              AND e.deleted_at IS NULL
              AND e.start_time >= ${startDate || sql`CURRENT_DATE`}
              AND e.start_time <= ${endDate || sql`CURRENT_DATE + INTERVAL '7 days'`}
            ORDER BY e.start_time
          `

          const agendaItems: Record<string, unknown>[] = events.map((e: Record<string, unknown>) => ({
            id: e.id,
            type: "event",
            title: e.title,
            start: e.start_time,
            end: e.end_time,
            allDay: e.all_day,
            category: e.category_name,
            color: e.category_color,
            location: e.location
          }))

          // Get todos with due dates
          if (includeTodos) {
            const todos = await sql`
              SELECT id, title, priority, due_date, status
              FROM todos
              WHERE user_id = ${userId}
                AND deleted_at IS NULL
                AND due_date IS NOT NULL
                AND due_date >= ${startDate || sql`CURRENT_DATE`}
                AND due_date <= ${endDate || sql`CURRENT_DATE + INTERVAL '7 days'`}
              ORDER BY due_date
            `
            for (const t of todos) {
              agendaItems.push({
                id: t.id,
                type: "todo",
                title: t.title,
                start: t.due_date,
                priority: t.priority,
                status: t.status
              })
            }
          }

          // Get milestones
          if (includeMilestones) {
            const milestones = await sql`
              SELECT m.id, m.title, m.target_date, m.status, p.name as project_name
              FROM mlp_when_milestones m
              LEFT JOIN projects p ON m.project_id = p.id
              WHERE m.user_id = ${userId}
                AND m.target_date IS NOT NULL
                AND m.target_date >= ${startDate || sql`CURRENT_DATE`}
                AND m.target_date <= ${endDate || sql`CURRENT_DATE + INTERVAL '7 days'`}
              ORDER BY m.target_date
            `
            for (const m of milestones) {
              agendaItems.push({
                id: m.id,
                type: "milestone",
                title: m.title,
                start: m.target_date,
                status: m.status,
                project: m.project_name
              })
            }
          }

          // Sort by start date/time
          agendaItems.sort((a, b) => new Date(a.start as string).getTime() - new Date(b.start as string).getTime())

          return mcpResponse({
            agenda: agendaItems,
            range: { start: startDate || "today", end: endDate || "+7 days" },
            count: agendaItems.length
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create calendar event
    // ==========================================
    server.tool(
      "create_event",
      "Create a new calendar event.",
      {
        title: z.string().describe("Event title"),
        startTime: z.string().describe("Start time (ISO format)"),
        endTime: z.string().optional().describe("End time (ISO format)"),
        allDay: z.boolean().optional().describe("Is all-day event"),
        description: z.string().optional().describe("Event description"),
        location: z.string().optional().describe("Event location"),
        categoryId: z.string().optional().describe("Category ID"),
        projectId: z.string().optional().describe("Link to project"),
        todoId: z.string().optional().describe("Link to todo"),
      },
      async ({ title, startTime, endTime, allDay, description, location, categoryId, projectId, todoId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (projectId) {
            const roleError = await projectWriteRoleError(projectId)
            if (roleError) return mcpError(roleError)
          }
          if (todoId) {
            const [todo] = await sql`SELECT id FROM todos WHERE id = ${todoId} AND user_id = ${userId} AND deleted_at IS NULL`
            if (!todo) return mcpError("Todo not found or access denied")
          }

          const [event] = await sql`
            INSERT INTO calendar_events (
              user_id, title, start_time, end_time, all_day, description, location,
              category_id, project_id, todo_id
            )
            VALUES (
              ${userId}, ${title}, ${startTime}, ${endTime || null}, ${allDay || false},
              ${description || null}, ${location || null}, ${categoryId || null},
              ${projectId || null}, ${todoId || null}
            )
            RETURNING id, title, start_time, end_time
          `

          return mcpResponse({
            created: true,
            id: event.id,
            title: event.title,
            start: event.start_time,
            end: event.end_time
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // AGENT JOBS TOOLS
    // ==========================================

    // ==========================================
    // Tool: List agent jobs
    // ==========================================
    server.tool(
      "list_agent_jobs",
      "List agent jobs (tasks assigned to AI agents) with optional filters, newest first. Lessons waiting to be sorted (titled Intake:) come after all other jobs; read those with lessons_waiting.",
      {
        status: z.enum(["pending", "claimed", "in_progress", "completed", "failed", "cancelled"]).optional().describe("Filter by status"),
        agentId: z.string().optional().describe("Filter by agent"),
        projectId: z.string().optional().describe("Filter by project"),
        brief: z.boolean().optional().describe("Return minimal fields"),
        limit: z.number().optional().describe("Max results"),
      },
      async ({ status, agentId, projectId, brief, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || DEFAULT_LIMIT, MAX_LIMIT)

          const jobs = await sql`
            SELECT j.*, p.name as project_name, j.assigned_to as agent_name, j.input->>'projectId' as project_id
            FROM agent_jobs j
            LEFT JOIN projects p ON p.id::text = j.input->>'projectId'
            WHERE j.created_by = ${userId}
              ${status ? sql`AND j.status = ${status}` : sql``}
              ${agentId ? sql`AND j.assigned_to = ${agentId}` : sql``}
              ${projectId ? sql`AND j.input->>'projectId' = ${projectId}` : sql``}
            ORDER BY (j.status = 'pending' AND j.title LIKE 'Intake:%'), j.created_at DESC
            LIMIT ${actualLimit}
          `

          const data = brief
            ? jobs.map((j: Record<string, unknown>) => ({
                id: j.id,
                title: truncate(j.title as string, 50),
                status: j.status,
                agent: j.agent_name,
                priority: j.priority
              }))
            : jobs.map((j: Record<string, unknown>) => ({
                id: j.id,
                title: j.title,
                description: truncate(j.description as string, 150),
                status: j.status,
                priority: j.priority,
                agent: j.agent_name,
                project: j.project_name,
                project_id: j.project_id,
                kind: (j.input as { kind?: string } | null)?.kind ?? "job",
                checkpoint: j.checkpoint,
                created_at: j.created_at,
                started_at: j.started_at,
                completed_at: j.completed_at
              }))

          return mcpResponse({ jobs: data, count: jobs.length })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Create agent job
    // ==========================================
    server.tool(
      "create_agent_job",
      "Create a new job for an AI agent to work on.",
      {
        title: z.string().describe("Job title"),
        description: z.string().optional().describe("Job description/instructions"),
        projectId: z.string().optional().describe("Link to project"),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional().describe("Priority (default: medium)"),
        metadata: z.record(z.string(), z.unknown()).optional().describe("Additional metadata"),
      },
      async ({ title, description, projectId, priority = "medium", metadata }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify project access if specified
          if (projectId) {
            const access = await verifyMcpProjectAccess(projectId)
            if (!access.hasAccess) return mcpError("Project not found or access denied")
            if (!access.canWrite) {
              const roleError = await projectWriteRoleError(projectId)
              if (roleError) return mcpError(roleError)
            }
          }

          const [job] = await sql`
            INSERT INTO agent_jobs (
              created_by, title, description, priority, status, input, tags
            )
            VALUES (
              ${userId}, ${title}, ${description || null},
              ${priority === "medium" ? "normal" : priority === "urgent" ? "critical" : priority}, 'pending',
              ${JSON.stringify({ ...(metadata || {}), kind: "job", projectId: projectId || null })}::jsonb, ARRAY['job']
            )
            RETURNING id, title, status, priority
          `

          return mcpResponse({
            created: true,
            id: job.id,
            title: job.title,
            status: job.status,
            priority: job.priority
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // Tool: Update agent job status
    // ==========================================
    server.tool(
      "update_job_status",
      "Update the status of an agent job. Agents use this to claim, start, complete, or fail jobs.",
      {
        jobId: z.string().describe("Job ID"),
        status: z.enum(["claimed", "in_progress", "completed", "failed", "cancelled"]).describe("New status"),
        checkpoint: z.string().optional().describe("Checkpoint data for resuming"),
        result: z.record(z.string(), z.unknown()).optional().describe("Result data (for completed jobs)"),
        error: z.string().optional().describe("Error message (for failed jobs)"),
      },
      async ({ jobId, status, checkpoint, result, error }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify job exists and user has access
          const [job] = await sql`
            SELECT id, status, created_by FROM agent_jobs WHERE id = ${jobId}
          `
          if (!job) return mcpError("Job not found")
          if (job.created_by !== userId) return mcpError("Access denied")

          // agent_jobs has no checkpoint, claimed_at or error_message column: a checkpoint and the claim time
          // are kept in metadata, and the failure text in "error".
          const [updated] = await sql`
            UPDATE agent_jobs
            SET
              status = ${status},
              metadata = COALESCE(metadata, '{}'::jsonb)
                || CASE WHEN ${checkpoint ?? null}::text IS NOT NULL THEN jsonb_build_object('checkpoint', ${checkpoint ?? null}::text) ELSE '{}'::jsonb END
                || CASE WHEN ${status === "claimed"} THEN jsonb_build_object('claimedAt', NOW()) ELSE '{}'::jsonb END,
              result = CASE WHEN ${result !== undefined} THEN ${JSON.stringify(result || {})}::jsonb ELSE result END,
              error = COALESCE(${error ?? null}, error),
              started_at = CASE WHEN ${status === "in_progress"} THEN NOW() ELSE started_at END,
              completed_at = CASE WHEN ${status === "completed" || status === "failed"} THEN NOW() ELSE completed_at END,
              updated_at = NOW()
            WHERE id = ${jobId}
            RETURNING id, title, status
          `

          return mcpResponse({
            updated: true,
            id: updated.id,
            title: updated.title,
            status: updated.status
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // DASHBOARD TOOLS
    // ==========================================

    // ==========================================
    // Tool: Get dashboard summary
    // ==========================================
    // Tool: project_workload — task counts for every project in one call.
    // Added 2026-10-03 after an agent trace showed "which project has the most
    // open tasks?" costing ~40 get_project_tasks calls (one per project) and
    // timing out at 60s. Counts match My Work: owned, not deleted, top-level
    // tasks only, open/active/done resolved by step_status_kind().
    server.tool(
      "project_workload",
      "Open, in-progress and done task counts for every project you own, in one call, busiest first. Use this instead of calling get_project_tasks per project.",
      {
        limit: z.number().int().min(1).max(100).optional().describe("Max projects (default 50)"),
      },
      async ({ limit }) => {
        try {
          const userId = getMcpUserId()
          const rows = (await sql`
            SELECT p.id, p.name, p.status AS project_status,
                   COUNT(*) FILTER (WHERE k.kind = 'open')::int   AS open,
                   COUNT(*) FILTER (WHERE k.kind = 'active')::int AS in_progress,
                   COUNT(*) FILTER (WHERE k.kind = 'done')::int   AS done
              FROM projects p
              LEFT JOIN project_steps ps
                     ON ps.project_id = p.id AND ps.deleted_at IS NULL AND ps.parent_task_id IS NULL
              LEFT JOIN LATERAL (SELECT step_status_kind(ps.project_id, ps.status) AS kind) k ON ps.id IS NOT NULL
             WHERE p.user_id = ${userId} AND p.deleted_at IS NULL
             GROUP BY p.id, p.name, p.status
             ORDER BY (COUNT(*) FILTER (WHERE k.kind IN ('open', 'active'))) DESC, p.name
             LIMIT ${Math.min(limit ?? 50, 100)}
          `) as { id: string; name: string; project_status: string; open: number; in_progress: number; done: number }[]
          return mcpResponse({
            projects: rows.map((r) => ({ id: r.id, name: r.name, status: r.project_status, open: r.open, inProgress: r.in_progress, done: r.done })),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // Owner, 2026-11-16: "I see you call neon to know what is in the project, you should have updated the MCP to be able
    // to handle these calls". Agents were reading the database for: cards across projects by column, what moved
    // recently, a card's subtasks, and the owner's reports. These two tools answer those, owner-scoped like the rest.
    server.tool(
      "find_cards",
      "Find cards across every project you own in one call: by column (status), recently changed, tag, parent card or words in the title. Returns id, project, column, kind, priority, holder and parent. Use instead of get_project_tasks per project.",
      {
        status: z.array(z.string()).optional().describe("Columns to include, e.g. [\"requested\",\"pending\",\"in-progress\"]"),
        projectId: z.string().optional().describe("Only this project"),
        changedSince: z.string().optional().describe("ISO time; only cards updated after it"),
        tag: z.string().optional().describe("Only cards carrying this tag"),
        parentId: z.string().optional().describe("Only the subtasks of this card"),
        topLevelOnly: z.boolean().optional().describe("Leave out subtasks (default false)"),
        text: z.string().optional().describe("Words that must appear in the title"),
        limit: z.number().int().min(1).max(500).optional().describe("Max cards (default 100)"),
      },
      async ({ status, projectId, changedSince, tag, parentId, topLevelOnly, text, limit }) => {
        try {
          const userId = getMcpUserId()
          const rows = (await sql`
            SELECT s.id, s.title, s.status, s.priority, s.work_kind, s.parent_task_id, s.claimed_by_id, s.tags,
                   s.updated_at, p.id AS project_id, p.name AS project_name,
                   (SELECT COUNT(*)::int FROM project_steps c WHERE c.parent_task_id = s.id AND c.deleted_at IS NULL) AS subtasks
              FROM project_steps s
              JOIN projects p ON p.id = s.project_id AND p.deleted_at IS NULL
             WHERE p.user_id = ${userId} AND s.deleted_at IS NULL
               AND (${projectId ?? null}::uuid IS NULL OR p.id = ${projectId ?? null}::uuid)
               AND (${status && status.length ? status : null}::text[] IS NULL OR s.status = ANY(${status && status.length ? status : null}::text[]))
               AND (${changedSince ?? null}::timestamptz IS NULL OR s.updated_at > ${changedSince ?? null}::timestamptz)
               AND (${tag ?? null}::text IS NULL OR ${tag ?? null} = ANY(COALESCE(s.tags, '{}')))
               AND (${parentId ?? null}::uuid IS NULL OR s.parent_task_id = ${parentId ?? null}::uuid)
               AND (${topLevelOnly ? true : null}::boolean IS NULL OR s.parent_task_id IS NULL)
               AND (${text ?? null}::text IS NULL OR s.title ILIKE '%' || ${text ?? ""} || '%')
             ORDER BY s.updated_at DESC
             LIMIT ${Math.min(limit ?? 100, 500)}
          `) as any[]
          return mcpResponse({
            count: rows.length,
            cards: rows.map((r) => ({
              id: r.id, title: r.title, column: r.status, priority: r.priority, kind: r.work_kind,
              project: { id: r.project_id, name: r.project_name }, parentId: r.parent_task_id,
              heldBy: r.claimed_by_id, subtasks: r.subtasks, tags: r.tags || [], updatedAt: r.updated_at,
            })),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "get_card",
      "One card in full: title, description, column, kind, priority, holder, project, parent, its steps (subtasks), its comments (oldest first) and its references: pictures, code samples and code references (add them with add_task_reference). Use this to read a card before working it.",
      { cardId: z.string().describe("The card (step) id, or its first 8 or more characters as gates prints it") },
      async ({ cardId: given }) => {
        try {
          const userId = getMcpUserId()
          const key = cardIdPrefix(given)
          if (!key) return mcpError(`"${given}" is not a card id: give the full id or at least its first 8 characters`)
          const found = (await sql`
            SELECT s.id, s.title, s.description, s.status, s.priority, s.work_kind, s.claimed_by_id, s.tags, s.parent_task_id,
                   s.progress, s.created_at, s.updated_at, s.metadata, p.id AS project_id, p.name AS project_name
              FROM project_steps s JOIN projects p ON p.id = s.project_id AND p.deleted_at IS NULL
             WHERE s.id::text LIKE ${key + "%"} AND s.deleted_at IS NULL AND p.user_id = ${userId}
             LIMIT 2
          `) as any[]
          if (found.length > 1) return mcpError(`More than one card starts with "${key}": give more of the id`)
          const [c] = found
          if (!c) return mcpError("Card not found")
          const cardId: string = c.id
          const steps = (await sql`
            SELECT id, title, status FROM project_steps WHERE parent_task_id = ${cardId} AND deleted_at IS NULL ORDER BY order_index, created_at
          `) as any[]
          const comments = (await sql`
            SELECT body, author_label, created_at FROM step_comments WHERE step_id = ${cardId} AND deleted_at IS NULL ORDER BY created_at
          `) as any[]
          return mcpResponse({
            id: c.id, title: c.title, description: c.description, column: c.status, priority: c.priority, kind: c.work_kind,
            heldBy: c.claimed_by_id, tags: c.tags || [], progress: c.progress, parentId: c.parent_task_id,
            project: { id: c.project_id, name: c.project_name }, createdAt: c.created_at, updatedAt: c.updated_at,
            steps: steps.map((s) => ({ id: s.id, title: s.title, column: s.status })),
            comments: comments.map((m) => ({ by: m.author_label || "owner", at: m.created_at, body: m.body })),
            references: cardReferences(c.metadata ?? null, c.description, process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") || ""),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_reports",
      "The owner's reports from the feedback form: what he said, the page, status, and the card each became. Filter by status (open, fixed, ...) or source.",
      {
        status: z.string().optional().describe("open, in_progress, fixed, ..."),
        source: z.string().optional().describe("The app it came from, e.g. ai-project-planner"),
        limit: z.number().int().min(1).max(200).optional().describe("Max reports (default 50)"),
      },
      async ({ status, source, limit }) => {
        try {
          const me = getMcpUserId()
          // Everyone's reports for the platform owner; anyone else sees only what they sent (same rule as GET /api/feedback).
          const only = isPlatformAdmin(me) ? null : me
          const rows = (await sql`
            SELECT id, source, route, title, comment, status, priority, created_at, metadata
              FROM feedback
             WHERE (${status ?? null}::text IS NULL OR status = ${status ?? null})
               AND (${source ?? null}::text IS NULL OR source = ${source ?? null})
               AND (${only}::text IS NULL OR reporter_user_id = ${only})
             ORDER BY created_at DESC
             LIMIT ${Math.min(limit ?? 50, 200)}
          `) as any[]
          return mcpResponse({
            count: rows.length,
            reports: rows.map((r) => ({
              id: r.id, source: r.source, page: r.route, title: r.title, said: r.comment, status: r.status,
              kind: r.metadata?.kind ?? null, cardId: r.metadata?.stepId ?? null, createdAt: r.created_at,
            })),
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "get_dashboard",
      "Get unified dashboard summary with projects, todos, ideas, and recent activity.",
      {
        brief: z.boolean().optional().describe("Return minimal fields"),
      },
      async ({ brief }) => {
        try {
          const userId = getMcpUserId()

          // Projects summary
          const [projectStats] = await sql`
            SELECT
              COUNT(*) as total,
              COUNT(*) FILTER (WHERE status = 'in-progress') as active,
              COUNT(*) FILTER (WHERE status = 'completed') as completed
            FROM projects
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          // Todos summary
          const [todoStats] = await sql`
            SELECT
              COUNT(*) as total,
              COUNT(*) FILTER (WHERE status = 'completed') as completed,
              COUNT(*) FILTER (WHERE due_date = CURRENT_DATE AND status != 'completed') as due_today,
              COUNT(*) FILTER (WHERE due_date < CURRENT_DATE AND status != 'completed') as overdue
            FROM todos
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          // Ideas summary
          const [ideaStats] = await sql`
            SELECT
              COUNT(*) as total,
              COUNT(*) FILTER (WHERE lifecycle = 'seed') as seeds,
              COUNT(*) FILTER (WHERE lifecycle = 'exploring') as exploring,
              COUNT(*) FILTER (WHERE lifecycle = 'refined') as refined
            FROM ideas
            WHERE user_id = ${userId} AND deleted_at IS NULL AND lifecycle != 'archived'
          `

          // Recent activity
          const recentActivity = await sql`
            (SELECT 'project' as type, id, name as title, updated_at FROM projects WHERE user_id = ${userId} AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 3)
            UNION ALL
            (SELECT 'todo' as type, id, title, updated_at FROM todos WHERE user_id = ${userId} AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 3)
            UNION ALL
            (SELECT 'idea' as type, id, title, updated_at FROM ideas WHERE user_id = ${userId} AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 3)
            ORDER BY updated_at DESC
            LIMIT 10
          `

          return mcpResponse({
            projects: {
              total: parseInt(projectStats?.total || '0'),
              active: parseInt(projectStats?.active || '0'),
              completed: parseInt(projectStats?.completed || '0')
            },
            todos: {
              total: parseInt(todoStats?.total || '0'),
              completed: parseInt(todoStats?.completed || '0'),
              dueToday: parseInt(todoStats?.due_today || '0'),
              overdue: parseInt(todoStats?.overdue || '0')
            },
            ideas: {
              total: parseInt(ideaStats?.total || '0'),
              seeds: parseInt(ideaStats?.seeds || '0'),
              exploring: parseInt(ideaStats?.exploring || '0'),
              refined: parseInt(ideaStats?.refined || '0')
            },
            recentActivity: brief
              ? recentActivity.map((a: Record<string, unknown>) => ({ type: a.type, title: truncate(a.title as string, 40) }))
              : recentActivity.map((a: Record<string, unknown>) => ({ type: a.type, id: a.id, title: a.title, updatedAt: a.updated_at }))
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // GLOBAL SEARCH TOOL
    // ==========================================

    // ==========================================
    // Tool: Global search
    // ==========================================
    server.tool(
      "global_search",
      "Search across all modules: projects, ideas, todos, board cards (tasks), decisions, documents.",
      {
        query: z.string().describe("Search query"),
        types: z.array(z.enum(["project", "idea", "todo", "task", "decision", "document"])).optional().describe("Types to search (default: all). task = the project boards' cards"),
        limit: z.number().optional().describe("Max results per type"),
      },
      async ({ query, types, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit || 5, 20)
          const searchTypes = types || ["project", "idea", "todo", "task", "decision", "document"]
          const results: Record<string, unknown[]> = {}
          // Every word must appear, in any order, in the title or text (card 662c85de: the whole query was matched as
          // one string, so any natural multi-word query found nothing).
          const words = query.trim().split(/\s+/).filter(Boolean).slice(0, 8)
          if (!words.length) return mcpError("Say what to search for")
          const pats = words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)

          if (searchTypes.includes("project")) {
            const projects = await sql`
              SELECT id, name as title, description, 'project' as type
              FROM projects
              WHERE user_id = ${userId} AND deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', name, description) NOT ILIKE w)
              LIMIT ${actualLimit}
            `
            results.projects = projects.map((p: Record<string, unknown>) => ({
              id: p.id, title: p.title, description: truncate(p.description as string, 80), type: p.type
            }))
          }

          if (searchTypes.includes("idea")) {
            const ideas = await sql`
              SELECT id, title, description, 'idea' as type
              FROM ideas
              WHERE user_id = ${userId} AND deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', title, description) NOT ILIKE w)
              LIMIT ${actualLimit}
            `
            results.ideas = ideas.map((i: Record<string, unknown>) => ({
              id: i.id, title: i.title, description: truncate(i.description as string, 80), type: i.type
            }))
          }

          if (searchTypes.includes("todo")) {
            const todos = await sql`
              SELECT id, title, description, 'todo' as type
              FROM todos
              WHERE user_id = ${userId} AND deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', title, description) NOT ILIKE w)
              LIMIT ${actualLimit}
            `
            results.todos = todos.map((t: Record<string, unknown>) => ({
              id: t.id, title: t.title, description: truncate(t.description as string, 80), type: t.type
            }))
          }

          // Board cards (2026-11-16: security findings moved to the boards were invisible to this search).
          if (searchTypes.includes("task")) {
            const tasks = await sql`
              SELECT s.id, s.title, s.description, s.status, p.name AS project
                FROM project_steps s JOIN projects p ON p.id = s.project_id AND p.deleted_at IS NULL
               WHERE p.user_id = ${userId} AND s.deleted_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', s.title, s.description) NOT ILIKE w)
               ORDER BY s.updated_at DESC
               LIMIT ${actualLimit}
            `
            results.tasks = tasks.map((s: Record<string, unknown>) => ({
              id: s.id, title: s.title, description: truncate(s.description as string, 80), type: "task", status: s.status, project: s.project,
            }))
          }

          if (searchTypes.includes("decision")) {
            const decisions = await sql`
              SELECT id, title, summary as description, 'decision' as type
              FROM mlp_why_decisions
              WHERE user_id = ${userId}
                AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', title, summary) NOT ILIKE w)
              LIMIT ${actualLimit}
            `
            results.decisions = decisions.map((d: Record<string, unknown>) => ({
              id: d.id, title: d.title, description: truncate(d.description as string, 80), type: d.type
            }))
          }

          if (searchTypes.includes("document")) {
            const documents = await sql`
              SELECT d.id, d.title, d.content as description, 'document' as type
              FROM documents d
              JOIN projects p ON d.project_id = p.id
              WHERE p.user_id = ${userId} AND d.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM unnest(${pats}::text[]) w WHERE concat_ws(' ', d.title, d.content) NOT ILIKE w)
              LIMIT ${actualLimit}
            `
            results.documents = documents.map((d: Record<string, unknown>) => ({
              id: d.id, title: d.title, description: truncate(d.description as string, 80), type: d.type
            }))
          }

          const totalMatches = Object.values(results).reduce((sum, arr) => sum + arr.length, 0)

          return mcpResponse({
            query,
            results,
            totalMatches
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // BACKBONE FOUNDATION TOOLS
    // Workers registry, delegation unlock, sources federation
    // (migrations 033-036)
    // ==========================================

    // ---------- Workers ----------

    server.tool(
      "register_worker",
      "Register an execution site (worker) — local Claude Code, cloud SDK, GPT/Gemini endpoint, human, cron, webhook. Returns the worker id.",
      {
        kind: z.string().describe("Worker kind, e.g. claude_code_local, openai_gpt5, human_owner"),
        name: z.string().describe("Human-readable worker name"),
        capabilities: z.record(z.string(), z.unknown()).optional().describe("Capability descriptor: { tools, models, max_context, supports_unlock, ... }"),
        status: z.enum(["active", "inactive", "busy", "error"]).optional().describe("Initial status (default: active)"),
        shared: z.boolean().optional().describe("Not supported over MCP: shared/system workers (user_id = null) are seeded by migration. Passing true is rejected."),
        metadata: z.record(z.string(), z.unknown()).optional().describe("Freeform metadata"),
      },
      async ({ kind, name, capabilities, status, shared, metadata }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          // Shared workers are visible to every tenant; no caller-held scope
          // proves platform authority (any user can mint an "admin" key), so
          // they are created only by migration. See BACKBONE_FOUNDATION.md #5.
          if (shared) {
            return mcpError("Shared/system workers cannot be registered over MCP; register a worker under your own account")
          }
          const worker = await createWorker({
            userId,
            kind,
            name,
            capabilities: (capabilities as Record<string, unknown>) ?? {},
            status: status ?? "active",
            metadata: (metadata as Record<string, unknown>) ?? {},
          })
          return mcpResponse({
            registered: true,
            id: worker.id,
            kind: worker.kind,
            name: worker.name,
            status: worker.status,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "heartbeat_worker",
      "Update a worker's liveness: sets last_seen_at = NOW() and updates status. Call on a schedule.",
      {
        workerId: z.string().describe("Worker id"),
        status: z.enum(["active", "inactive", "busy", "error"]).optional().describe("New status (default: active)"),
      },
      async ({ workerId, status }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const existing = await getWorker(workerId)
          if (!existing) return mcpError("Worker not found")
          // Only the owner may change a worker's status. Shared (user_id NULL)
          // workers are listed to every tenant, so no tenant may rewrite them.
          if (existing.user_id !== userId) {
            return mcpError("Access denied")
          }
          const updated = await updateWorkerStatus(workerId, status ?? "active")
          if (!updated) return mcpError("Worker not found")
          return mcpResponse({
            heartbeat: true,
            id: updated.id,
            status: updated.status,
            last_seen_at: updated.last_seen_at,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_workers",
      "List registered workers. Returns the caller's workers plus shared system workers by default.",
      {
        kind: z.string().optional().describe("Filter by worker kind"),
        status: z.enum(["active", "inactive", "busy", "error"]).optional().describe("Filter by status"),
        includeShared: z.boolean().optional().describe("Include shared/system workers (default: true)"),
        limit: z.number().optional().describe("Max results (default: 50)"),
      },
      async ({ kind, status, includeShared, limit }) => {
        try {
          const userId = getMcpUserId()
          const workers = await listWorkers({
            userId,
            kind,
            status,
            includeShared: includeShared ?? true,
            limit,
          })
          return mcpResponse({
            workers: workers.map((w) => ({
              id: w.id,
              kind: w.kind,
              name: w.name,
              status: w.status,
              shared: w.user_id === null,
              last_seen_at: w.last_seen_at,
              capabilities: w.capabilities,
            })),
            count: workers.length,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ---------- Job claim / unlock lifecycle ----------

    server.tool(
      "claim_job",
      "Worker claims an agent_job: sets worker_id and status='claimed'. Fails if another worker already holds it.",
      {
        jobId: z.string().describe("Agent job id"),
        workerId: z.string().describe("Worker id claiming the job"),
      },
      async ({ jobId, workerId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          // Verify the job is owned by this user
          const [job] = await sql`
            SELECT id, created_by FROM agent_jobs WHERE id = ${jobId}
          `
          if (!job) return mcpError("Job not found")
          if (job.created_by !== userId) return mcpError("Access denied")
          // Verify the worker belongs to this user (or is shared)
          const worker = await getWorker(workerId)
          if (!worker) return mcpError("Worker not found")
          if (worker.user_id !== null && worker.user_id !== userId) {
            return mcpError("Access denied on worker")
          }
          const claimed = await claimJob(jobId, workerId)
          if (!claimed) return mcpError("Job could not be claimed (already held or wrong status)")
          return mcpResponse({
            claimed: true,
            id: claimed.id,
            status: claimed.status,
            worker_id: claimed.worker_id,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "request_unlock",
      "Agent transitions a job to 'awaiting-unlock': pauses execution until the owner acts, approves, or decides.",
      {
        jobId: z.string().describe("Agent job id"),
        prompt: z.string().describe("What the owner needs to do/decide/approve"),
      },
      async ({ jobId, prompt }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const [job] = await sql`
            SELECT id, created_by FROM agent_jobs WHERE id = ${jobId}
          `
          if (!job) return mcpError("Job not found")
          if (job.created_by !== userId) return mcpError("Access denied")
          const updated = await transitionJobToUnlock(jobId, prompt)
          if (!updated) return mcpError("Unable to transition job")
          return mcpResponse({
            unlock_requested: true,
            id: updated.id,
            status: updated.status,
            unlock_prompt: updated.unlock_prompt,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "resolve_unlock",
      "Owner resolves a job awaiting unlock: moves it back to 'queued' so a worker can resume. Accepts an optional note (approval/rejection rationale).",
      {
        jobId: z.string().describe("Agent job id"),
        note: z.string().optional().describe("Owner note captured at resolution time"),
      },
      async ({ jobId, note }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const [job] = await sql`
            SELECT id, created_by, status FROM agent_jobs WHERE id = ${jobId}
          `
          if (!job) return mcpError("Job not found")
          if (job.created_by !== userId) return mcpError("Access denied")
          if (job.status !== "awaiting-unlock") {
            return mcpError(`Job is not awaiting unlock (status=${job.status})`)
          }
          const resolved = await resolveUnlock(jobId, userId, note)
          if (!resolved) return mcpError("Unable to resolve unlock")
          return mcpResponse({
            resolved: true,
            id: resolved.id,
            status: resolved.status,
            unlock_resolved_at: resolved.unlock_resolved_at,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_awaiting_unlocks",
      "Owner query: list all agent jobs currently in status 'awaiting-unlock'. This is 'what's waiting for me?'. Each question comes with its options and context.",
      {
        limit: z.number().optional().describe("Max results (default: 50)"),
      },
      async ({ limit }) => {
        try {
          const userId = getMcpUserId()
          const jobs = await listAwaitingUnlocks({ userId, limit })
          return mcpResponse({
            jobs: jobs.map((j) => ({
              id: j.id,
              title: j.title,
              unlock_prompt: j.unlock_prompt,
              ...questionParts(j),
              parent_step_id: j.parent_step_id,
              worker_id: j.worker_id,
              created_at: j.created_at,
            })),
            count: jobs.length,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ---------- Inbox: ask the owner, read the answer ----------
    // request_unlock needs a job to already exist and nothing let the agent
    // read the answer back, so it was never used. ask_owner creates the
    // question directly (an agent_jobs row in awaiting-unlock); the owner
    // answers on /inbox with one tap; get_answer returns it.
    server.tool(
      "ask_owner",
      "Ask the owner a question they answer from their phone at /inbox. Offer 2-6 short options for a one-tap answer, or none for a free-text reply. Returns a questionId — call get_answer with it later; do not block waiting. Use for decisions and approvals only the owner can make.",
      {
        question: z.string().describe("The question, answerable at a glance"),
        options: z.array(z.string()).optional().describe("2-6 short choices (<=120 chars each). Omit for a free-text answer."),
        context: z.string().optional().describe("What the owner needs to know to answer — what you found, what each option implies"),
        projectId: z.string().optional().describe("Project this is about (defaults to the active project, if any)"),
        stepId: z.string().optional().describe("The card this question holds up. The card moves to Blocked, naming the question, and returns to Up next when the owner answers. Leave out when no card waits on the answer."),
        useCase: z.string().max(120).optional().describe("The People and flows use case (its id) this question holds up. While it is open, that use case's gaps are listed as the owner's, naming this question, not as agents' work."),
        useCases: z.array(z.string().min(1).max(120)).max(20).optional().describe("More use case ids the same question holds up"),
        reviewYes: z.string().max(120).optional().describe("For a question asking the owner to review use cases: the option that means they are right, word for word. Answering exactly that marks every named use case (useCase, useCases) reviewed as his own act; any other answer leaves them waiting."),
        askedBy: z.string().optional().describe("Your stable agent name, shown on the card and used to route the answer back (e.g. claude-code@planner)"),
        askedFrom: z.string().optional().describe("Where you are working: the folder or machine. Lets the answer find you, or your project, later"),
        images: z.array(z.object({ base64: z.string(), caption: z.string().optional(), option: z.string().optional().describe("The exact words of the option this picture shows: the card then shows that option as its picture, and pressing the picture chooses it. For a matter of taste, mock each option on the live page in your own tab and send one picture per option."), current: z.boolean().optional().describe("This picture shows how it is now; shown first, marked as the current one") })).optional().describe("Up to 4 pictures that show what you are asking about (PNG, JPEG or WebP as base64, each under 1.5 MB, 3 MB together). Crop to the part that matters; give each a short caption."),
      },
      async ({ question, options, context, projectId, stepId, useCase, useCases, reviewYes, askedBy, askedFrom, images }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          const pid = projectId ?? getActiveProjectId() ?? undefined
          if (pid) await requireMcpProjectWriteAccess(pid)
          if (stepId) {
            const stepError = await stepWriteError(stepId, pid)
            if (stepError) return mcpError(stepError)
          }
          const built = buildQuestionInput({ question, options, context, projectId: pid, stepId, useCase, useCases, reviewYes })
          if (!built.ok) return mcpError(built.error)
          // A review question names real use cases: a mistyped id would leave the owner's yes marking nothing.
          if (built.value.input.reviewYes && pid) {
            const { loadFlows } = await import("@/lib/people/store")
            const { questionUseCases } = await import("@/lib/inbox")
            const known = new Set((await loadFlows(pid)).doc.flows.map((f) => f.id))
            const unknown = questionUseCases(built.value.input).filter((u) => !known.has(u))
            if (unknown.length) return mcpError(`No use case ${unknown.map((u) => `"${u}"`).join(", ")} in this project's People and flows. Its use cases: ${[...known].join(", ")}`)
          }
          // Pictures for context (owner, 2026-11-16). Checked first, stored before the question exists, so a
          // question never points at a picture that is not there.
          const { readPictures, pictureKey } = await import("@/lib/inbox/pictures")
          const pics = readPictures(images, options ?? [])
          if (!pics.ok) return mcpError(pics.error)
          const kept: { key: string; caption: string | null; option?: string | null; current?: boolean }[] = []
          if (pics.value.length) {
            const { uploadToR2, isR2Configured } = await import("@/lib/storage/r2-client")
            if (!isR2Configured()) return mcpError("File storage is not configured on this server, so pictures cannot be kept. Ask again without images.")
            const pictureSet = crypto.randomUUID()
            for (let i = 0; i < pics.value.length; i++) {
              const p = pics.value[i], key = pictureKey(userId, pictureSet, i, p.type)
              await uploadToR2(key, Buffer.from(p.base64, "base64"), `image/${p.type}`)
              kept.push({ key, caption: p.caption, ...(p.option ? { option: p.option } : {}), ...(p.current ? { current: true } : {}) })
            }
          }
          const questionInput = kept.length ? { ...built.value.input, images: kept } : built.value.input
          // A question asked without askedBy still says who asked: the name of the key it came in on (walk 'agent-ask',
          // 2026-11-14: questions without it recorded neither, so the asker could not claim the answer by name).
          let asker = askedBy?.trim() || null
          const ctxKey = getMcpContextOrNull()?.apiKeyId ?? null
          if (!asker && ctxKey) {
            const [k] = (await sql`SELECT name FROM api_keys WHERE id = ${ctxKey}`) as { name: string | null }[]
            if (k?.name) asker = `key: ${String(k.name).slice(0, 80)}`
          }
          const meta = { ...(askedFrom ? { askedFrom: askedFrom.slice(0, 300) } : {}), ...(ctxKey ? { apiKeyId: ctxKey } : {}) }
          const [job] = await sql`
            INSERT INTO agent_jobs (title, description, created_by, assigned_to, status, priority, input, tags, parent_step_id, unlock_prompt, metadata)
            VALUES (
              ${built.value.question.slice(0, 255)}, ${built.value.input.context}, ${userId}, ${asker ?? "mcp-client"},
              'awaiting-unlock', 'normal', ${JSON.stringify(questionInput)}::jsonb, ARRAY['question'],
              ${built.value.input.stepId}, ${built.value.question},
              ${JSON.stringify(meta)}::jsonb
            )
            RETURNING id, status
          `
          // The card it is about waits with it (card f473b5d4): blocked, naming this question, until he answers.
          // Write access to the card was checked above. A failure here never loses the question.
          let card: Awaited<ReturnType<typeof holdCardForQuestion>> = null
          try {
            card = await holdCardForQuestion({ id: job.id, stepId: built.value.input.stepId, text: built.value.question, askedBy: asker })
          } catch (e) {
            console.error("ask_owner: the card could not be held for its question:", e)
          }
          // Tell the owner's phone (when they turned that on). Never holds the question up.
          await notifyOwner(userId, "question", { id: job.id, text: built.value.question, projectId: built.value.input.projectId })
          return mcpResponse({
            questionId: job.id,
            status: job.status,
            options: built.value.input.options,
            pictures: kept.length,
            ...(card ? { card: { id: card.id, title: card.title, blocked: card.moved === "blocked" } } : {}),
            next_actions: [
              `Carry on with other work; call get_answer({ questionId: "${job.id}" }) later. The owner answers at /inbox.`,
              ...(card?.moved === "blocked" ? [`Card "${card.title}" is now Blocked, waiting on this question, and nobody holds it. His answer returns it to Up next; take it again from there.`] : []),
            ],
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )
    server.tool(
      "question_about",
      "Say which People and flows use cases an open question of yours holds up. Adds to any already named. While it is open, their gaps are listed as the owner's, naming the question.",
      {
        questionId: z.string().uuid().describe("The questionId from ask_owner"),
        useCase: z.string().min(1).max(120).optional().describe("One use case's id in the project's People and flows"),
        useCases: z.array(z.string().min(1).max(120)).max(20).optional().describe("Several use case ids, when one question holds up more than one"),
      },
      async ({ questionId, useCase, useCases }) => {
        try {
          const userId = getMcpUserId()
          const [job] = (await sql`
            SELECT id, status, input->>'projectId' AS project_id FROM agent_jobs
            WHERE id = ${questionId} AND created_by = ${userId} AND input->>'kind' = 'question'
          `) as { id: string; status: string; project_id: string | null }[]
          if (!job) return mcpError("Question not found")
          if (job.status !== "awaiting-unlock") return mcpError("That question is already answered; nothing waits on it.")
          if (!job.project_id) return mcpError("That question names no project, so it cannot hold up a use case.")
          const { loadFlows } = await import("@/lib/people/store")
          const flows = await loadFlows(job.project_id)
          const asked = [...(useCase ? [useCase] : []), ...(useCases ?? [])]
          if (!asked.length) return mcpError("Name the use case: useCase, or useCases for several.")
          const missing = asked.filter((u) => !flows.doc.flows.some((f) => f.id === u))
          if (missing.length) return mcpError(`No use case ${missing.map((m) => `"${m}"`).join(", ")} in that project's People and flows. Its ids: ${flows.doc.flows.map((f) => f.id).join(", ")}`)
          const [row] = (await sql`SELECT input FROM agent_jobs WHERE id = ${questionId}`) as { input: unknown }[]
          const list = addQuestionUseCases(row?.input, asked)
          await sql`UPDATE agent_jobs SET input = input || jsonb_build_object('useCases', ${JSON.stringify(list)}::jsonb), updated_at = NOW() WHERE id = ${questionId}`
          const names = list.map((u) => flows.doc.flows.find((f) => f.id === u)?.name ?? u)
          return mcpResponse({ questionId, useCases: list, names, next_actions: ["Their gaps are now listed under the owner while the question is open."] })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )
    server.tool(
      "get_answer",
      "Read the owner's answer to a question asked with ask_owner. Returns answered:false while it is still waiting.",
      { questionId: z.string().describe("The questionId from ask_owner") },
      async ({ questionId }) => {
        try {
          const userId = getMcpUserId()
          const [job] = await sql`
            SELECT id, status, unlock_note, unlock_resolved_at, result, unlock_prompt
            FROM agent_jobs WHERE id = ${questionId} AND created_by = ${userId}
          `
          if (!job) return mcpError("Question not found")
          if (job.status === "awaiting-unlock") {
            return mcpResponse({ answered: false, question: job.unlock_prompt, next_actions: ["Still waiting on the owner. Check again later; do not loop on this."] })
          }
          const answer = (job.result as { answer?: { option: string | null; reply: string | null } } | null)?.answer ?? null
          return mcpResponse({
            answered: job.status !== "cancelled",
            status: job.status,
            option: answer?.option ?? null,
            reply: answer?.reply ?? null,
            note: job.unlock_note,
            answeredAt: job.unlock_resolved_at,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )
    // ---------- Sources (federation scaffolding) ----------

    // A source link is only as private as its parent. Check the caller can
    // reach every parent named: a step through its project (write access to
    // link, read access to list), a job or todo only if the caller owns it —
    // the same rules claim_job and update_todo already apply.
    async function sourceParentAccessError(
      parents: { stepId?: string; jobId?: string; todoId?: string },
      needWrite: boolean,
    ): Promise<string | null> {
      const userId = getMcpUserId()
      if (parents.stepId) {
        const [step] = await sql`SELECT project_id FROM project_steps WHERE id = ${parents.stepId}`
        if (!step) return "Step not found or access denied"
        const access = await verifyMcpProjectAccess(step.project_id as string)
        if (!access.hasAccess) return "Step not found or access denied"
        if (needWrite && !access.canWrite) return "You have view-only access to this project"
      }
      if (parents.jobId) {
        const [job] = await sql`SELECT created_by FROM agent_jobs WHERE id = ${parents.jobId}`
        if (!job || job.created_by !== userId) return "Job not found or access denied"
      }
      if (parents.todoId) {
        const [todo] = await sql`
          SELECT id FROM todos WHERE id = ${parents.todoId} AND user_id = ${userId} AND deleted_at IS NULL
        `
        if (!todo) return "Todo not found or access denied"
      }
      return null
    }

    server.tool(
      "create_source",
      "Link a planner entity (step, job, or todo) to an external source (GitHub issue, Vercel deployment, agent-com job, ...). Schema-only — no sync logic yet.",
      {
        kind: z.string().describe("Source kind, e.g. github_issue, vercel_deployment, agent_com_job"),
        stepId: z.string().optional().describe("Target project_step id"),
        jobId: z.string().optional().describe("Target agent_job id"),
        todoId: z.string().optional().describe("Target todo id"),
        externalId: z.string().optional().describe("Upstream record id"),
        externalUrl: z.string().optional().describe("Upstream deep link"),
        status: z.string().optional().describe("Upstream status snapshot"),
        metadata: z.record(z.string(), z.unknown()).optional().describe("Freeform metadata"),
      },
      async ({ kind, stepId, jobId, todoId, externalId, externalUrl, status, metadata }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()
          if (!stepId && !jobId && !todoId) {
            return mcpError("At least one of stepId, jobId, todoId must be set")
          }
          const denied = await sourceParentAccessError({ stepId, jobId, todoId }, true)
          if (denied) return mcpError(denied)
          const source = await createSource({
            userId,
            kind,
            stepId,
            jobId,
            todoId,
            externalId,
            externalUrl,
            status,
            metadata: (metadata as Record<string, unknown>) ?? {},
          })
          return mcpResponse({
            created: true,
            id: source.id,
            kind: source.kind,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_sources_for_step",
      "List external sources linked to a project step.",
      {
        stepId: z.string().describe("Project step id"),
      },
      async ({ stepId }) => {
        try {
          const denied = await sourceParentAccessError({ stepId }, false)
          if (denied) return mcpError(denied)
          const sources = await listSourcesForStep(stepId)
          return mcpResponse({
            sources: sources.map((s) => ({
              id: s.id,
              kind: s.kind,
              external_id: s.external_id,
              external_url: s.external_url,
              status: s.status,
              last_synced_at: s.last_synced_at,
            })),
            count: sources.length,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_sources_for_job",
      "List external sources linked to an agent job.",
      {
        jobId: z.string().describe("Agent job id"),
      },
      async ({ jobId }) => {
        try {
          const denied = await sourceParentAccessError({ jobId }, false)
          if (denied) return mcpError(denied)
          const sources = await listSourcesForJob(jobId)
          return mcpResponse({
            sources: sources.map((s) => ({
              id: s.id,
              kind: s.kind,
              external_id: s.external_id,
              external_url: s.external_url,
              status: s.status,
              last_synced_at: s.last_synced_at,
            })),
            count: sources.length,
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )
    // ==========================================
    // TIER 1: INQUIRY — Read-only library tools
    // ==========================================

    server.tool(
      "library_list_skills",
      "List skills from the prompt library. Filter by category, status, or search term.",
      {
        category: z.string().optional().describe("Filter by category (e.g. 'database', 'api', 'auth', 'payments', 'ui', 'testing', 'devops')"),
        status: z.enum(["draft", "active", "deprecated"]).optional().describe("Filter by lifecycle status (default: active)"),
        search: z.string().optional().describe("Search term matched against name, title, description"),
        limit: z.number().optional().describe("Max results (default 20, max 100)"),
      },
      async ({ category, status, search, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
          const statusFilter = status ?? "active"
          const searchPattern = search ? `%${search}%` : null

          const rows = await sql`
            SELECT id, name, title, category, description, status, version,
                   prerequisites, provides, usage_count, success_count, failure_count,
                   created_at, visibility
            FROM skills
            WHERE deleted_at IS NULL
              AND (user_id = ${userId} OR visibility IN ('public'))
              AND status = ${statusFilter}
              AND (${category}::text IS NULL OR category = ${category})
              AND (${searchPattern}::text IS NULL
                   OR name ILIKE ${searchPattern}
                   OR title ILIKE ${searchPattern}
                   OR description ILIKE ${searchPattern})
            ORDER BY usage_count DESC, title ASC
            LIMIT ${actualLimit}
          `

          return mcpResponse({
            success: true,
            data: {
              skills: rows.map((r: Record<string, unknown>) => ({
                id: r.id,
                name: r.name,
                title: r.title,
                category: r.category,
                description: truncate(r.description as string, 150),
                status: r.status,
                version: r.version,
                prerequisites: r.prerequisites,
                provides: r.provides,
                usage_count: r.usage_count,
                success_count: r.success_count,
                failure_count: r.failure_count,
                visibility: r.visibility,
              })),
              count: rows.length,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_list_templates",
      "List feature templates from the prompt library. Filter by category, status, or search term.",
      {
        category: z.string().optional().describe("Filter by category (e.g. 'auth', 'payments', 'commerce', 'communication')"),
        status: z.enum(["draft", "active", "deprecated"]).optional().describe("Filter by lifecycle status (default: active)"),
        search: z.string().optional().describe("Search term matched against name, title, description"),
        limit: z.number().optional().describe("Max results (default 20, max 100)"),
      },
      async ({ category, status, search, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
          const statusFilter = status ?? "active"
          const searchPattern = search ? `%${search}%` : null

          const rows = await sql`
            SELECT id, name, title, category, description, status, version,
                   required_skills, applicable_protocols, insertion_strategy,
                   parallelism_hint, usage_count, success_count, failure_count,
                   created_at, visibility
            FROM feature_templates
            WHERE deleted_at IS NULL
              AND (user_id = ${userId} OR visibility IN ('public'))
              AND status = ${statusFilter}
              AND (${category}::text IS NULL OR category = ${category})
              AND (${searchPattern}::text IS NULL
                   OR name ILIKE ${searchPattern}
                   OR title ILIKE ${searchPattern}
                   OR description ILIKE ${searchPattern})
            ORDER BY usage_count DESC, title ASC
            LIMIT ${actualLimit}
          `

          return mcpResponse({
            success: true,
            data: {
              templates: rows.map((r: Record<string, unknown>) => ({
                id: r.id,
                name: r.name,
                title: r.title,
                category: r.category,
                description: truncate(r.description as string, 150),
                status: r.status,
                version: r.version,
                required_skills: r.required_skills,
                applicable_protocols: r.applicable_protocols,
                insertion_strategy: r.insertion_strategy,
                parallelism_hint: r.parallelism_hint,
                usage_count: r.usage_count,
                success_count: r.success_count,
                failure_count: r.failure_count,
                visibility: r.visibility,
              })),
              count: rows.length,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_list_protocols",
      "List protocols from the prompt library. Filter by category, trigger_event, or status.",
      {
        category: z.string().optional().describe("Filter by category (e.g. 'security', 'data-integrity', 'deployment', 'testing')"),
        trigger_event: z.string().optional().describe("Filter by trigger event (e.g. 'before_migration', 'before_deploy')"),
        status: z.enum(["draft", "active", "deprecated"]).optional().describe("Filter by lifecycle status (default: active)"),
        limit: z.number().optional().describe("Max results (default 20, max 100)"),
      },
      async ({ category, trigger_event, status, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
          const statusFilter = status ?? "active"

          const rows = await sql`
            SELECT id, name, title, category, description, trigger_event,
                   violation_severity, applies_to_types, status, version,
                   triggered_count, violated_count, blocked_count, created_at, visibility
            FROM protocols
            WHERE deleted_at IS NULL
              AND (user_id = ${userId} OR visibility IN ('public'))
              AND status = ${statusFilter}
              AND (${category}::text IS NULL OR category = ${category})
              AND (${trigger_event}::text IS NULL OR trigger_event = ${trigger_event})
            ORDER BY triggered_count DESC, title ASC
            LIMIT ${actualLimit}
          `

          return mcpResponse({
            success: true,
            data: {
              protocols: rows.map((r: Record<string, unknown>) => ({
                id: r.id,
                name: r.name,
                title: r.title,
                category: r.category,
                description: truncate(r.description as string, 150),
                trigger_event: r.trigger_event,
                violation_severity: r.violation_severity,
                applies_to_types: r.applies_to_types,
                status: r.status,
                version: r.version,
                triggered_count: r.triggered_count,
                violated_count: r.violated_count,
                blocked_count: r.blocked_count,
                visibility: r.visibility,
              })),
              count: rows.length,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_get",
      "Get full details and 5W+H envelope for a skill, feature_template, or protocol.",
      {
        type: z.enum(["skill", "feature_template", "protocol"]).describe("Entity type"),
        id: z.string().describe("UUID of the entity"),
      },
      async ({ type, id }) => {
        try {
          const userId = getMcpUserId()
          const table = type === "skill" ? "skills" : type === "feature_template" ? "feature_templates" : "protocols"
          // sql.unsafe() returns a SQL fragment for safe interpolation, NOT a query executor.
          const tableFragment = sql.unsafe(table)
          const rows = await sql`SELECT * FROM ${tableFragment} WHERE id = ${id}::uuid AND deleted_at IS NULL AND (user_id = ${userId}::uuid OR visibility IN ('public'))`

          if (!rows[0]) return mcpError(`${type} not found or access denied`)

          return mcpResponse({ success: true, data: { [type]: rows[0] } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_search",
      "Fuzzy search across skills, feature_templates, and protocols by name/title/description.",
      {
        query: z.string().describe("Search term"),
        types: z.array(z.enum(["skill", "feature_template", "protocol"])).optional().describe("Entity types to search (default: all three)"),
        limit: z.number().optional().describe("Max results per type (default 10)"),
      },
      async ({ query, types, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? 10, 50)
          // Tokenize: any-term OR match ranked by matched-term count, so natural
          // multi-word queries widen results instead of requiring the full phrase
          const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 8)
          const patterns = (terms.length > 0 ? terms : [query]).map((t) => `%${t}%`)
          const searchTypes = types ?? ["skill", "feature_template", "protocol"]

          const results: Record<string, unknown[]> = {}

          if (searchTypes.includes("skill")) {
            results.skills = await sql`
              SELECT id, name, title, category, description, status, version, usage_count
              FROM skills
              WHERE deleted_at IS NULL AND (user_id = ${userId} OR visibility IN ('public'))
                AND status = 'active'
                AND (name ILIKE ANY(${patterns}::text[]) OR title ILIKE ANY(${patterns}::text[]) OR description ILIKE ANY(${patterns}::text[]))
              ORDER BY (SELECT COUNT(*) FROM unnest(${patterns}::text[]) p
                        WHERE name ILIKE p OR title ILIKE p OR description ILIKE p) DESC,
                       usage_count DESC
              LIMIT ${actualLimit}
            `
          }

          if (searchTypes.includes("feature_template")) {
            results.feature_templates = await sql`
              SELECT id, name, title, category, description, status, version, usage_count
              FROM feature_templates
              WHERE deleted_at IS NULL AND (user_id = ${userId} OR visibility IN ('public'))
                AND status = 'active'
                AND (name ILIKE ANY(${patterns}::text[]) OR title ILIKE ANY(${patterns}::text[]) OR description ILIKE ANY(${patterns}::text[]))
              ORDER BY (SELECT COUNT(*) FROM unnest(${patterns}::text[]) p
                        WHERE name ILIKE p OR title ILIKE p OR description ILIKE p) DESC,
                       usage_count DESC
              LIMIT ${actualLimit}
            `
          }

          if (searchTypes.includes("protocol")) {
            results.protocols = await sql`
              SELECT id, name, title, category, description, trigger_event, status, version
              FROM protocols
              WHERE deleted_at IS NULL AND (user_id = ${userId} OR visibility IN ('public'))
                AND status = 'active'
                AND (name ILIKE ANY(${patterns}::text[]) OR title ILIKE ANY(${patterns}::text[]) OR description ILIKE ANY(${patterns}::text[]))
              ORDER BY (SELECT COUNT(*) FROM unnest(${patterns}::text[]) p
                        WHERE name ILIKE p OR title ILIKE p OR description ILIKE p) DESC,
                       triggered_count DESC
              LIMIT ${actualLimit}
            `
          }

          return mcpResponse({ success: true, data: results })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "get_5wh",
      "Return the 5W+H documentation envelope for any entity, plus a completeness score.",
      {
        entity_type: z.string().describe("Entity type (e.g. 'skill', 'feature_template', 'protocol', 'work_order', 'idea', 'todo')"),
        entity_id: z.string().describe("UUID of the entity"),
      },
      async ({ entity_type, entity_id }) => {
        try {
          const userId = getMcpUserId()

          const lookup = await fetchEntityEnvelope(entity_type, entity_id, userId)
          if (!lookup.ok) {
            return mcpError(
              lookup.reason === "unknown_type"
                ? `Unknown entity_type: ${entity_type}. Known types: ${lookup.knownTypes.join(", ")}`
                : `${entity_type} not found or access denied`
            )
          }

          const envelope = lookup.envelope

          if (!envelope || Object.keys(envelope as object).length === 0) {
            return mcpResponse({
              success: true,
              data: { envelope: null, score: 0, filled: [], empty: [], note: "No envelope stored yet" },
            })
          }

          // Import and use auditCompleteness
          const { auditCompleteness, validateEnvelope } = await import("@/lib/validation/documentation-5wh")
          try {
            const parsed = validateEnvelope(envelope)
            const audit = auditCompleteness(parsed)
            return mcpResponse({ success: true, data: { envelope: parsed, ...audit } })
          } catch {
            return mcpResponse({
              success: true,
              data: { envelope, score: 0, filled: [], empty: [], note: "Envelope stored but failed validation" },
            })
          }
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "find_attempts",
      "Find attempted solutions (prior-art lookup). Pass entity_type+entity_id for entity-scoped lookup, or omit entity_id for recent cross-entity attempts.",
      {
        entity_type: z.string().optional().describe("Entity type to scope lookup (e.g. 'work_order_step', 'idea')"),
        entity_id: z.string().optional().describe("Entity UUID — omit for general prior-art lookup"),
        outcome: z.enum(["failed", "abandoned", "superseded", "inconclusive"]).optional().describe("Filter by outcome"),
        search: z.string().optional().describe("Search against approach text"),
        limit: z.number().optional().describe("Max results (default 20)"),
        statementId: z.string().uuid().optional().describe("Only attempts recorded under this statement (record_attempt's statementId)"),
      },
      async ({ entity_type, entity_id, outcome, search, limit, statementId }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT)
          const searchPattern = search ? `%${search}%` : null

          const rows = await sql`
            SELECT id, entity_type, entity_id, approach, outcome, failure_mode,
                   root_cause, lessons_learned, prevention_strategy, tried_at, created_at,
                   metadata->>'statement_id' AS statement_id
            FROM attempted_solutions
            WHERE deleted_at IS NULL
              AND user_id = ${userId}
              AND (${entity_type}::text IS NULL OR entity_type = ${entity_type})
              AND (${entity_id}::text IS NULL OR entity_id = ${entity_id}::uuid)
              AND (${outcome}::text IS NULL OR outcome = ${outcome})
              AND (${searchPattern}::text IS NULL OR approach ILIKE ${searchPattern})
              AND (${statementId ?? null}::text IS NULL OR metadata->>'statement_id' = ${statementId ?? null})
            ORDER BY tried_at DESC
            LIMIT ${actualLimit}
          `

          return mcpResponse({ success: true, data: { attempts: rows, count: rows.length } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "find_related",
      "Return the entity_relations neighborhood for an entity (up to 2 hops).",
      {
        entity_type: z.string().describe("Entity type (e.g. 'skill', 'feature_template', 'work_order')"),
        entity_id: z.string().describe("Entity UUID"),
        hops: z.union([z.literal(1), z.literal(2)]).optional().describe("Neighborhood depth — 1 or 2 hops (default: 1)"),
        relation_types: z.array(z.string()).optional().describe("Filter by relation types (e.g. ['supersedes','derives_from'])"),
      },
      async ({ entity_type, entity_id, hops, relation_types }) => {
        try {
          const userId = getMcpUserId()
          const depth = hops ?? 1

          let edgeRows: Record<string, unknown>[]

          if (depth === 2) {
            edgeRows = await sql`
              WITH RECURSIVE neighborhood AS (
                SELECT * FROM entity_relations
                WHERE user_id = ${userId} AND deleted_at IS NULL
                  AND ((from_entity_type = ${entity_type} AND from_entity_id = ${entity_id}::uuid)
                    OR (to_entity_type = ${entity_type} AND to_entity_id = ${entity_id}::uuid))
                UNION
                SELECT er.* FROM entity_relations er
                INNER JOIN neighborhood n ON
                    (er.from_entity_type = n.to_entity_type AND er.from_entity_id = n.to_entity_id)
                 OR (er.to_entity_type = n.from_entity_type AND er.to_entity_id = n.from_entity_id)
                WHERE er.user_id = ${userId} AND er.deleted_at IS NULL
              )
              SELECT DISTINCT id, from_entity_type, from_entity_id, to_entity_type, to_entity_id,
                     relation_type, confidence, created_at
              FROM neighborhood
              WHERE (${relation_types}::text[] IS NULL OR relation_type = ANY(${relation_types ?? null}::text[]))
              LIMIT 200
            `
          } else {
            edgeRows = await sql`
              SELECT id, from_entity_type, from_entity_id, to_entity_type, to_entity_id,
                     relation_type, confidence, created_at
              FROM entity_relations
              WHERE user_id = ${userId} AND deleted_at IS NULL
                AND ((from_entity_type = ${entity_type} AND from_entity_id = ${entity_id}::uuid)
                  OR (to_entity_type = ${entity_type} AND to_entity_id = ${entity_id}::uuid))
                AND (${relation_types}::text[] IS NULL OR relation_type = ANY(${relation_types ?? null}::text[]))
              ORDER BY created_at DESC
              LIMIT 100
            `
          }

          const edges = edgeRows.map((r) => ({
            id: r.id,
            from: { type: String(r.from_entity_type), id: String(r.from_entity_id) },
            to: { type: String(r.to_entity_type), id: String(r.to_entity_id) },
            relation_type: r.relation_type,
            confidence: r.confidence,
            created_at: r.created_at,
          }))
          // Program 1 F8 (card cfc3cf90): each end carries its title, so a hop needs no follow-up lookups.
          const titles = await lookupTitles(edges.flatMap((e) => [e.from, e.to]), userId)
          return mcpResponse({
            success: true,
            data: {
              edges: withTitles(edges, titles),
              count: edgeRows.length,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "get_knowledge_graph",
      "Return graph-ready JSON from entity_relations. Optionally center on a focus entity (2-hop neighborhood).",
      {
        projectId: z.string().optional().describe("Filter edges to entities in a project (via where.project_id in 5wh — soft filter)"),
        entityTypes: z.array(z.string()).optional().describe("Limit to these entity types on either side of an edge"),
        focusEntityType: z.string().optional().describe("Center graph on this entity type"),
        focusEntityId: z.string().optional().describe("Center graph on this entity UUID"),
        limit: z.number().optional().describe("Max edges (default 200, max 500)"),
      },
      async ({ entityTypes, focusEntityType, focusEntityId, limit }) => {
        try {
          const userId = getMcpUserId()
          const actualLimit = Math.min(limit ?? 200, 500)

          let edgeRows: Record<string, unknown>[]

          if (focusEntityType && focusEntityId) {
            edgeRows = await sql`
              WITH RECURSIVE neighborhood AS (
                SELECT * FROM entity_relations
                WHERE user_id = ${userId} AND deleted_at IS NULL
                  AND ((from_entity_type = ${focusEntityType} AND from_entity_id = ${focusEntityId}::uuid)
                    OR (to_entity_type = ${focusEntityType} AND to_entity_id = ${focusEntityId}::uuid))
                UNION
                SELECT er.* FROM entity_relations er
                INNER JOIN neighborhood n ON
                    (er.from_entity_type = n.to_entity_type AND er.from_entity_id = n.to_entity_id)
                 OR (er.to_entity_type = n.from_entity_type AND er.to_entity_id = n.from_entity_id)
                WHERE er.user_id = ${userId} AND er.deleted_at IS NULL
              )
              SELECT DISTINCT * FROM neighborhood LIMIT ${actualLimit}
            `
          } else {
            edgeRows = await sql`
              SELECT * FROM entity_relations
              WHERE user_id = ${userId} AND deleted_at IS NULL
                AND (${entityTypes}::text[] IS NULL
                     OR from_entity_type = ANY(${entityTypes ?? null}::text[])
                     OR to_entity_type = ANY(${entityTypes ?? null}::text[]))
              ORDER BY created_at DESC
              LIMIT ${actualLimit}
            `
          }

          const nodeKeys = new Set<string>()
          for (const r of edgeRows) {
            nodeKeys.add(`${r.from_entity_type}::${r.from_entity_id}`)
            nodeKeys.add(`${r.to_entity_type}::${r.to_entity_id}`)
          }

          const edges = edgeRows.map((r) => ({
            id: r.id,
            source: r.from_entity_id,
            target: r.to_entity_id,
            sourceType: r.from_entity_type,
            targetType: r.to_entity_type,
            type: r.relation_type,
            confidence: Number(r.confidence),
            createdAt: r.created_at,
          }))

          const byType: Record<string, number> = {}
          const nodeList = Array.from(nodeKeys).map((key) => {
            const parts = key.split("::")
            const t = parts[0]
            const id = parts[1]
            byType[t] = (byType[t] ?? 0) + 1
            return { id, type: t }
          })

          return mcpResponse({
            success: true,
            data: {
              nodes: nodeList,
              edges,
              counts: { nodes: nodeList.length, edges: edges.length, byType },
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // TIER 2: ADMIN — Create/update/promote tools
    // ==========================================

    server.tool(
      "library_create_skill",
      "Create a new skill in the prompt library with a 5W+H envelope.",
      {
        name: z.string().describe("Short kebab-case slug (e.g. 'drizzle-migration')"),
        title: z.string().describe("Display name (e.g. 'Drizzle Migration')"),
        description: z.string().describe("What this skill is about"),
        body: z.string().describe("The actual instruction/prompt body (markdown)"),
        category: z.string().optional().describe("Category (e.g. 'database', 'api', 'auth', 'payments', 'ui', 'testing', 'devops')"),
        prerequisites: z.array(z.string()).optional().describe("Skill names that must be in scope before this one"),
        provides: z.array(z.string()).optional().describe("Capability tags this skill provides"),
        rationale: z.string().describe("Why this skill exists — required for the 5W+H envelope"),
        projectId: z.string().optional().describe("Optional project scope (null = global user skill)"),
        visibility: z.enum(["private", "project", "public"]).optional().describe("Visibility (default: private)"),
      },
      async ({ name, title, description, body, category, prerequisites, provides, rationale, projectId, visibility }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (projectId) {
            const roleError = await projectWriteRoleError(projectId)
            if (roleError) return mcpError(roleError)
          }

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale, project_id: projectId },
            { userId, projectId },
            { type: "skill", title, summary: description, rationale },
            "legacy"
          )
          if (!envelopeResult.ok) {
            return mcpError("Failed to build 5W+H envelope")
          }

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_library_create_skill"

          const [row] = await sql`
            INSERT INTO skills (
              name, title, category, description, body,
              prerequisites, provides,
              status, version, user_id, project_id, visibility,
              documentation_5wh, metadata
            ) VALUES (
              ${name}, ${title}, ${category ?? null}, ${description}, ${body},
              ${prerequisites ?? []}, ${provides ?? []},
              'active', 1, ${userId}, ${projectId ?? null}, ${visibility ?? "private"},
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            RETURNING id, name, title, status, version, created_at
          `

          return mcpResponse({ success: true, data: { created: true, skill: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_create_template",
      "Create a new feature template in the prompt library.",
      {
        name: z.string().describe("Short kebab-case slug (e.g. 'stripe-subscription-checkout')"),
        title: z.string().describe("Display name"),
        description: z.string().describe("What this template does"),
        steps: z.array(z.object({
          order: z.number().optional(),
          title: z.string(),
          skill_ref: z.string().optional(),
          acceptance: z.array(z.string()).optional(),
          instructions: z.string().optional(),
          prerequisites: z.array(z.string()).optional(),
          provides: z.array(z.string()).optional(),
          requires: z.array(z.string()).optional(),
        })).describe("Template steps — each step has a title and optional skill_ref"),
        required_skills: z.array(z.string()).optional().describe("Skill names referenced across steps"),
        category: z.string().optional().describe("Category (e.g. 'auth', 'payments', 'commerce')"),
        default_acceptance_criteria: z.array(z.string()).optional().describe("Default AC applied to all derived work orders"),
        applicable_protocols: z.array(z.string()).optional().describe("Protocol names that apply to this template"),
        default_prompts: z.array(z.object({
          trigger_event: z.string(),
          body: z.string(),
          version: z.number().optional(),
        })).optional().describe("Embedded prompt bodies keyed by trigger_event"),
        rationale: z.string().describe("Why this template exists — required for 5W+H envelope"),
        projectId: z.string().optional().describe("Optional project scope"),
        visibility: z.enum(["private", "project", "public"]).optional(),
      },
      async ({ name, title, description, steps, required_skills, category, default_acceptance_criteria, applicable_protocols, default_prompts, rationale, projectId, visibility }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (projectId) {
            const roleError = await projectWriteRoleError(projectId)
            if (roleError) return mcpError(roleError)
          }

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale, project_id: projectId },
            { userId, projectId },
            { type: "feature_template", title, summary: description, rationale },
            "legacy"
          )
          if (!envelopeResult.ok) return mcpError("Failed to build 5W+H envelope")

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_library_create_template"

          const [row] = await sql`
            INSERT INTO feature_templates (
              name, title, category, description, steps,
              required_skills, default_acceptance_criteria, applicable_protocols, default_prompts,
              status, version, user_id, project_id, visibility,
              documentation_5wh, metadata
            ) VALUES (
              ${name}, ${title}, ${category ?? null}, ${description}, ${JSON.stringify(steps ?? [])}::jsonb,
              ${required_skills ?? []}, ${default_acceptance_criteria ?? []},
              ${applicable_protocols ?? []}, ${JSON.stringify(default_prompts ?? [])}::jsonb,
              'active', 1, ${userId}, ${projectId ?? null}, ${visibility ?? "private"},
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            RETURNING id, name, title, status, version, created_at
          `

          return mcpResponse({ success: true, data: { created: true, template: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "library_create_protocol",
      "Create a new enforcement protocol in the prompt library.",
      {
        name: z.string().describe("Short kebab-case slug (e.g. 'always-validate-migration-safety')"),
        title: z.string().describe("Display name"),
        description: z.string().describe("What this protocol enforces"),
        trigger_event: z.string().describe("When this protocol fires (e.g. 'before_migration', 'before_deploy')"),
        rule_body: z.string().describe("The enforced text / prompt body (markdown)"),
        violation_severity: z.enum(["info", "warning", "error", "fatal"]).optional().describe("Severity on violation (default: warning)"),
        applies_to_types: z.array(z.string()).optional().describe("Entity types this applies to"),
        rationale: z.string().describe("Why this protocol exists — required for 5W+H envelope"),
        projectId: z.string().optional().describe("Optional project scope"),
        visibility: z.enum(["private", "project", "public"]).optional(),
      },
      async ({ name, title, description, trigger_event, rule_body, violation_severity, applies_to_types, rationale, projectId, visibility }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (projectId) {
            const roleError = await projectWriteRoleError(projectId)
            if (roleError) return mcpError(roleError)
          }

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale, project_id: projectId },
            { userId, projectId },
            { type: "protocol", title, summary: description, rationale },
            "legacy"
          )
          if (!envelopeResult.ok) return mcpError("Failed to build 5W+H envelope")

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_library_create_protocol"

          const [row] = await sql`
            INSERT INTO protocols (
              name, title, category, description, trigger_event, rule_body,
              violation_severity, applies_to_types,
              status, version, user_id, project_id, visibility,
              documentation_5wh, metadata
            ) VALUES (
              ${name}, ${title}, ${null}, ${description}, ${trigger_event}, ${rule_body},
              ${violation_severity ?? "warning"}, ${applies_to_types ?? []},
              'active', 1, ${userId}, ${projectId ?? null}, ${visibility ?? "private"},
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            RETURNING id, name, title, trigger_event, violation_severity, status, version, created_at
          `

          return mcpResponse({ success: true, data: { created: true, protocol: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "entity_link",
      "Create a typed entity_relation link between two entities.",
      {
        from_entity_type: z.string().describe("Source entity type (e.g. 'work_order', 'skill', 'idea')"),
        from_entity_id: z.string().describe("Source entity UUID"),
        to_entity_type: z.string().describe("Target entity type"),
        to_entity_id: z.string().describe("Target entity UUID"),
        relation_type: z.enum([
          "supersedes", "derives_from", "related_to", "conflicts_with",
          "implements", "blocks", "part_of", "references", "promoted_from",
          "addresses", "inspired_by"
        ]).describe("Typed relation"),
        confidence: z.number().min(0).max(1).optional().describe("Confidence score 0–1 (default: 1.0)"),
        rationale: z.string().describe("Why this link exists — required for 5W+H envelope"),
      },
      async ({ from_entity_type, from_entity_id, to_entity_type, to_entity_id, relation_type, confidence, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale },
            { userId },
            { type: "entity_relation", title: `${from_entity_type} → ${to_entity_type}`, summary: rationale, rationale },
            "legacy"
          )
          if (!envelopeResult.ok) return mcpError("Failed to build 5W+H envelope")

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_entity_link"

          const [row] = await sql`
            INSERT INTO entity_relations (
              from_entity_type, from_entity_id, to_entity_type, to_entity_id,
              relation_type, confidence, user_id, created_by_type, created_by_id,
              documentation_5wh, metadata
            ) VALUES (
              ${from_entity_type}, ${from_entity_id}::uuid, ${to_entity_type}, ${to_entity_id}::uuid,
              ${relation_type}, ${confidence ?? 1.0}, ${userId}, 'agent', 'mcp',
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            ON CONFLICT (from_entity_type, from_entity_id, to_entity_type, to_entity_id, relation_type, user_id)
            DO UPDATE SET confidence = EXCLUDED.confidence, updated_at = NOW()
            RETURNING id, relation_type, confidence, created_at
          `

          return mcpResponse({ success: true, data: { created: true, relation: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "record_attempt",
      "Record a failed/abandoned/superseded approach as an attempted_solution for prior-art tracking.",
      {
        entity_type: z.string().describe("Type of the entity this attempt applies to (e.g. 'work_order_step', 'idea', 'todo')"),
        entity_id: z.string().describe("UUID of the entity"),
        approach: z.string().describe("One-line summary of what was tried"),
        outcome: z.enum(["failed", "abandoned", "superseded", "inconclusive"]).describe("How this attempt ended"),
        lessons_learned: z.string().describe("What we now know (required — no point recording without learnings)"),
        failure_mode: z.string().optional().describe("How it failed (e.g. 'timeout', 'wrong-output', 'crash')"),
        root_cause: z.string().optional().describe("Diagnosed reason for failure"),
        prevention_strategy: z.string().optional().describe("How to avoid this in future"),
        rationale: z.string().describe("Context for why this attempt was made — required for 5W+H envelope"),
        projectId: z.string().optional().describe("Optional project scope"),
        statementId: z.string().uuid().optional().describe("The statement (gate guide) this was tried under, so find_attempts({ statementId }) lists what was tried under it"),
      },
      async ({ entity_type, entity_id, approach, outcome, lessons_learned, failure_mode, root_cause, prevention_strategy, rationale, projectId, statementId }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (projectId) {
            const roleError = await projectWriteRoleError(projectId)
            if (roleError) return mcpError(roleError)
          }

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale, project_id: projectId },
            { userId, projectId },
            { type: "attempted_solution", title: approach, summary: lessons_learned, rationale },
            "legacy"
          )
          if (!envelopeResult.ok) return mcpError("Failed to build 5W+H envelope")

          // A statement named here must be one of the caller's own (card 586b4e83, part 4).
          if (statementId) {
            const [guide] = await sql`SELECT id FROM gate_guides WHERE id = ${statementId}::uuid AND user_id = ${userId}`
            if (!guide) return mcpError(`No statement ${statementId} of yours. List them with gate_guides.`)
          }

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_record_attempt"
          if (statementId) metadata.statement_id = statementId

          const [row] = await sql`
            INSERT INTO attempted_solutions (
              entity_type, entity_id, approach, outcome, lessons_learned,
              failure_mode, root_cause, prevention_strategy,
              user_id, project_id, attempted_by_type, attempted_by_id,
              documentation_5wh, metadata
            ) VALUES (
              ${entity_type}, ${entity_id}::uuid, ${approach}, ${outcome}, ${lessons_learned},
              ${failure_mode ?? null}, ${root_cause ?? null}, ${prevention_strategy ?? null},
              ${userId}, ${projectId ?? null}, 'agent', 'mcp',
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            RETURNING id, entity_type, entity_id, outcome, created_at
          `

          return mcpResponse({ success: true, data: { created: true, attempt: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "compose_work_order",
      "Compose and insert a work order (from a feature_template or ad-hoc steps). Returns the composed plan with all steps inserted.",
      {
        project_id: z.string().describe("Project UUID this work order belongs to"),
        title: z.string().describe("Work order title"),
        description: z.string().optional().describe("Work order description"),
        source_template_id: z.string().optional().describe("UUID of a feature_template to compose from"),
        ad_hoc_steps: z.array(z.object({
          title: z.string(),
          description: z.string().optional(),
          step_type: z.enum(["task", "checkpoint", "gate", "protocol_check", "verification"]).optional(),
          prerequisites: z.array(z.string()).optional(),
          provides: z.array(z.string()).optional(),
          requires: z.array(z.string()).optional(),
          instructions: z.string().optional(),
          acceptance_criteria: z.array(z.string()).optional(),
          required_capabilities: z.array(z.string()).optional(),
        })).optional().describe("Ad-hoc steps if not using a template"),
        insertion_strategy: z.enum(["atomic", "extends", "replaces", "enriches"]).optional().describe("Insertion strategy (default: atomic)"),
        auto_approve: z.boolean().optional().describe("Immediately set status to 'approved' (default: false = 'proposed')"),
      },
      async ({ project_id, title, description, source_template_id, ad_hoc_steps, insertion_strategy, auto_approve }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify project access
          const access = await verifyMcpProjectAccess(project_id)
          if (!access.hasAccess) return mcpError("Project not found or access denied")
          if (!access.canWrite) return mcpError("No write access to this project")

          let plan: Awaited<ReturnType<typeof import("@/lib/work-orders/compose").composeFromTemplate>>
          let sourceType: string = "ad_hoc"
          let sourceTemplateVersion: number | null = null

          if (source_template_id) {
            const { composeFromTemplate } = await import("@/lib/work-orders/compose")
            plan = await composeFromTemplate(source_template_id, userId)
            sourceType = "feature_template"

            // Get template version
            const [tmpl] = await sql`SELECT version FROM feature_templates WHERE id = ${source_template_id} LIMIT 1`
            sourceTemplateVersion = tmpl?.version ?? 1
          } else if (ad_hoc_steps && ad_hoc_steps.length > 0) {
            const { composeFromSpecs } = await import("@/lib/work-orders/compose")
            plan = composeFromSpecs(ad_hoc_steps.map(s => ({
              title: s.title,
              description: s.description,
              step_type: s.step_type ?? "task",
              prerequisites: s.prerequisites ?? [],
              provides: s.provides ?? [],
              requires: s.requires ?? [],
              instructions: s.instructions,
              acceptance_criteria: s.acceptance_criteria ?? [],
              required_capabilities: s.required_capabilities ?? [],
            })))
          } else {
            return mcpError("Provide either source_template_id or ad_hoc_steps")
          }

          const { buildEnvelopeForWrite, envelopeForSql, stampEnvelopeOrigin } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { project_id },
            { userId, projectId: project_id },
            { type: "work_order", title, summary: description ?? title, rationale: `Composed via MCP compose_work_order` },
            "legacy"
          )
          if (!envelopeResult.ok) return mcpError("Failed to build 5W+H envelope")

          const metadata = stampEnvelopeOrigin({}, envelopeResult.origin)
          metadata.envelope_origin = "mcp_compose_work_order"

          const initialStatus = auto_approve ? "approved" : "proposed"

          // Insert work order
          const [wo] = await sql`
            INSERT INTO work_orders (
              title, description, source_type, source_template_id, source_template_version,
              insertion_strategy, parallelism_recommended, status,
              user_id, project_id, created_by_type, created_by_id,
              approved_at, documentation_5wh, metadata
            ) VALUES (
              ${title}, ${description ?? null}, ${sourceType}, ${source_template_id ?? null}, ${sourceTemplateVersion},
              ${insertion_strategy ?? "atomic"}, ${plan.max_parallelism},
              ${initialStatus}, ${userId}, ${project_id}, 'agent', 'mcp',
              ${auto_approve ? new Date().toISOString() : null},
              ${envelopeForSql(envelopeResult.envelope)}::jsonb, ${JSON.stringify(metadata)}::jsonb
            )
            RETURNING id, title, status, created_at
          `

          // Two-phase insert so prerequisite UUIDs can be resolved:
          // 1) insert each step with prerequisites = '{}' (no UUIDs known yet)
          // 2) walk plan.steps[i].prerequisite_indices → look up inserted step UUIDs by step_order
          //    → UPDATE the row's prerequisites column with the resolved UUID[]
          // Without this, work_order_check_in('completion') cannot auto-promote downstream
          // steps because the recompute query has no UUIDs to match against.
          const insertedSteps: Record<string, unknown>[] = []
          const stepIdsByOrder: Record<number, string> = {}
          for (const step of plan.steps) {
            const [s] = await sql`
              INSERT INTO work_order_steps (
                work_order_id, step_order, level, parallel_group,
                title, description, step_type, source_skill_id, source_skill_version,
                prerequisites, provides, requires, instructions, acceptance_criteria,
                required_capabilities, status, documentation_5wh, metadata
              ) VALUES (
                ${wo.id}, ${step.step_order}, ${step.level}, ${step.parallel_group ?? null},
                ${step.title}, ${step.description ?? null}, ${step.step_type ?? "task"},
                ${step.source_skill_id ?? null}, ${step.source_skill_version ?? null},
                ${[]}::uuid[], ${step.provides ?? []}, ${step.requires ?? []},
                ${step.instructions ?? null}, ${step.acceptance_criteria ?? []},
                ${step.required_capabilities ?? []},
                ${step.level === 0 ? "ready" : "pending"},
                ${envelopeForSql(envelopeResult.envelope)}::jsonb,
                ${JSON.stringify({ envelope_origin: "mcp_compose_work_order" })}::jsonb
              )
              RETURNING id, title, step_order, level, status
            `
            insertedSteps.push(s)
            stepIdsByOrder[step.step_order] = s.id as string
          }

          // Second pass: resolve prerequisite_indices → step UUIDs and update each row
          for (const step of plan.steps) {
            const idxs = (step as { prerequisite_indices?: number[] }).prerequisite_indices ?? []
            if (idxs.length === 0) continue
            const prereqIds = idxs
              .map((idx) => stepIdsByOrder[idx])
              .filter((id): id is string => Boolean(id))
            if (prereqIds.length === 0) continue
            await sql`
              UPDATE work_order_steps
                 SET prerequisites = ${prereqIds}::uuid[],
                     updated_at = NOW()
               WHERE id = ${stepIdsByOrder[step.step_order]}::uuid
            `
          }

          // Increment usage_count on template
          if (source_template_id) {
            await sql`UPDATE feature_templates SET usage_count = usage_count + 1, last_used_at = NOW() WHERE id = ${source_template_id}`
          }

          const readySteps = insertedSteps.filter((s) => s.status === "ready")
          return mcpResponse({
            success: true,
            data: {
              work_order: { id: wo.id, title: wo.title, status: wo.status, created_at: wo.created_at },
              steps: insertedSteps,
              plan_meta: {
                max_parallelism: plan.max_parallelism,
                cycles_detected: plan.cycles_detected,
                warnings: plan.warnings,
              },
              next_actions: [
                auto_approve
                  ? `${readySteps.length} step(s) are 'ready' — call work_order_claim_step({ work_order_id: '${wo.id}', step_id: <one of the ready step ids>, agent_id: <your id>, agent_type: 'agent' }) to claim one.`
                  : `work_order is 'proposed' — call POST /api/work-orders/${wo.id} with { status: 'approved' } OR re-compose with auto_approve: true to start claiming.`,
                plan.max_parallelism > 1
                  ? `max_parallelism=${plan.max_parallelism} — multiple agents can claim parallel-group steps simultaneously.`
                  : null,
                plan.cycles_detected ? `WARNING: cycle detected in DAG — review warnings[] before executing.` : null,
              ].filter(Boolean),
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "work_order_claim_step",
      "Claim a ready work_order_step. Returns JIT instructions for the claimed step.",
      {
        work_order_id: z.string().describe("Work order UUID"),
        step_id: z.string().describe("Step UUID to claim"),
        agent_id: z.string().describe("Agent identifier claiming this step"),
        agent_type: z.enum(["user", "agent", "system"]).optional().describe("Agent type (default: agent)"),
      },
      async ({ work_order_id, step_id, agent_id, agent_type }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Verify step belongs to the work order and is in 'ready' status
          const [step] = await sql`
            SELECT s.*, wo.project_id, wo.status as wo_status, wo.source_template_id
            FROM work_order_steps s
            JOIN work_orders wo ON wo.id = s.work_order_id
            WHERE s.id = ${step_id}::uuid
              AND s.work_order_id = ${work_order_id}::uuid
              AND wo.user_id = ${userId}
          `
          if (!step) return mcpError("Step not found or access denied")
          const roleError = await rowProjectWriteError(step.project_id)
          if (roleError) return mcpError(roleError)
          if (step.wo_status === "cancelled" || step.wo_status === "failed") {
            return mcpError(`Work order is in terminal state: ${step.wo_status}`)
          }

          const now = new Date().toISOString()

          // Atomic claim: only a 'ready' step can be claimed (pending = prerequisites
          // unmet), and the status guard in the UPDATE prevents double-claims
          const claimedRows = await sql`
            UPDATE work_order_steps
            SET status = 'claimed', claimed_by_type = ${agent_type ?? "agent"}, claimed_by_id = ${agent_id},
                claimed_at = ${now}, updated_at = ${now}
            WHERE id = ${step_id}::uuid AND status = 'ready'
            RETURNING id
          `
          if (claimedRows.length === 0) {
            return mcpError(`Step is not available to claim (current status: ${step.status})`)
          }

          // Ensure work order is in_progress
          await sql`
            UPDATE work_orders
            SET status = CASE WHEN status = 'approved' THEN 'in_progress' ELSE status END,
                started_at = CASE WHEN started_at IS NULL THEN ${now} ELSE started_at END,
                updated_at = ${now}
            WHERE id = ${work_order_id}::uuid
          `

          // Log claim check-in
          await sql`
            INSERT INTO work_order_check_ins (step_id, work_order_id, event_type, message, by_type, by_id, user_id)
            VALUES (${step_id}::uuid, ${work_order_id}::uuid, 'claim', ${`Step claimed by ${agent_id}`}, ${agent_type ?? "agent"}, ${agent_id}, ${userId})
          `

          return mcpResponse({
            success: true,
            data: {
              claimed: true,
              step: {
                id: step.id,
                title: step.title,
                step_type: step.step_type,
                level: step.level,
                instructions: step.instructions,
                acceptance_criteria: step.acceptance_criteria,
                required_capabilities: step.required_capabilities,
              },
              next_actions: [
                `BEFORE starting: call find_attempts({ entity_type: 'work_order_step', search: '${(step.title as string).slice(0, 40)}' }) to read prior-art / lessons.`,
                `WHILE working: call work_order_check_in({ work_order_id: '${work_order_id}', step_id: '${step.id}', event_type: 'progress', message: '<what you did>' }) at meaningful milestones.`,
                `ON COMPLETION: work_order_check_in({ ..., event_type: 'completion', outcome_summary: '<what got built>', outcome_artifacts: [{kind, ref, url?}] }).`,
                `ON BLOCKER: work_order_check_in({ ..., event_type: 'blocker', message: '<what blocks you>' }) — response.prior_art[] returns matching attempted_solutions.`,
                `ON FAILURE you cannot recover: work_order_check_in({ ..., event_type: 'failure' }) THEN record_attempt({ entity_type: 'work_order_step', entity_id: '${step.id}', approach, outcome: 'failed', lessons_learned }).`,
                // Program 1 F5 (card cfc3cf90): an ad-hoc work order has no template, so the hint names the real one or says what to score instead.
                step.source_template_id
                  ? `AFTER completion: record_spec_outcome({ spec_source_type: 'feature_template', spec_source_id: '${step.source_template_id}', applied_to_type: 'work_order_step', applied_to_id: '${step.id}', outcome: 'success' | 'partial' | 'failed' }).`
                  : `AFTER completion: this work order has no template. If you applied a skill, protocol or feature template from the library in this step, score it: record_spec_outcome({ spec_source_type: '<skill|protocol|feature_template>', spec_source_id: '<its id>', applied_to_type: 'work_order_step', applied_to_id: '${step.id}', outcome }). If you used none, skip this.`,
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "work_order_check_in",
      "Fire a check-in event on a work_order_step. On completion: validates affected surfaces via Truth Seeker contracts (BLOCKS completion if required validators failed/missing); auto-promotes newly-ready steps when allowed. On failure/blocker, returns matching prior_art from attempted_solutions.",
      {
        work_order_id: z.string().describe("Work order UUID"),
        step_id: z.string().describe("Step UUID"),
        event_type: z.enum(["claim", "progress", "blocker", "protocol_violation", "retry", "completion", "failure", "release"]).describe("Event type"),
        message: z.string().optional().describe("Human-readable message for this event"),
        payload: z.record(z.string(), z.unknown()).optional().describe("Structured event data"),
        outcome_summary: z.string().optional().describe("Required on completion/failure — summary of what happened"),
        outcome_artifacts: z.array(z.object({
          kind: z.string(),
          ref: z.string(),
          url: z.string().optional(),
        })).optional().describe("Artifacts produced on completion — used to identify affected catalog surfaces for the validation gate"),
        validation_results: z.array(z.object({
          validator_tool: z.string(),
          surface_canonical_id: z.string(),
          passed: z.boolean(),
          notes: z.string().optional(),
        })).optional().describe("Results from running the required validators per affected surface. Required on 'completion' if the catalog has explicit contracts for any affected surface — otherwise completion will be blocked. Call analyze_impact or list_required_validations first to see what's required."),
      },
      async ({ work_order_id, step_id, event_type, message, payload, outcome_summary, outcome_artifacts, validation_results }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const [step] = await sql`
            SELECT s.*, wo.project_id
            FROM work_order_steps s
            JOIN work_orders wo ON wo.id = s.work_order_id
            WHERE s.id = ${step_id}::uuid AND s.work_order_id = ${work_order_id}::uuid AND wo.user_id = ${userId}
          `
          if (!step) return mcpError("Step not found or access denied")
          const roleError = await rowProjectWriteError(step.project_id)
          if (roleError) return mcpError(roleError)
          const bindingError = mcpWriteBindingError(step.project_id as string | null)
          if (bindingError) return mcpError(bindingError)

          const now = new Date().toISOString()

          // ─── COMPLETION GATE (Idea H Wave 3) ──────────────────────────────────
          // BEFORE persisting the check-in event for a 'completion', resolve
          // outcome_artifacts → affected catalog surfaces and check the validation
          // contracts. If required validators are missing or failed, block the
          // completion and return next_actions describing what the agent must run.
          // ──────────────────────────────────────────────────────────────────────
          if (event_type === "completion" && outcome_artifacts && outcome_artifacts.length > 0) {
            const refs = outcome_artifacts.map((a) => a.ref)
            const kinds = outcome_artifacts.map((a) => a.kind)
            // Match by canonical_id (e.g. 'mcp:foo') OR by location.file_path
            const affected = await sql`
              SELECT *
              FROM surfaces
              WHERE user_id = ${userId}
                AND deleted_at IS NULL
                AND (
                  canonical_id = ANY(${refs}::text[])
                  OR location->>'file_path' = ANY(${refs}::text[])
                )
            ` as unknown as Array<{ id: string; canonical_id: string; kind: string; project_id: string | null; location: Record<string, unknown>; signature: Record<string, unknown>; content_hash: string | null; status: string; documentation_5wh: Record<string, unknown> }>

            if (affected.length > 0) {
              const { getValidationsForBatch, evaluateGate } = await import("@/lib/catalog/validate")
              const required = await getValidationsForBatch(affected as never, 'on_modify', userId)

              if (required.length > 0) {
                const decision = evaluateGate(required, validation_results ?? null)

                if (!decision.allow_completion) {
                  // Log the gate-blocked check-in for audit
                  const [blockedCheckin] = await sql`
                    INSERT INTO work_order_check_ins (step_id, work_order_id, event_type, message, payload, by_type, by_id, user_id)
                    VALUES (${step_id}::uuid, ${work_order_id}::uuid, 'protocol_violation',
                            ${`Completion blocked by validation gate: ${decision.block_reason}`},
                            ${JSON.stringify({ gate_blocked: true, block_reason: decision.block_reason, kinds_of_artifacts: kinds, affected_surface_ids: affected.map(a => a.id) })}::jsonb,
                            'system', 'completion_gate', ${userId})
                    RETURNING id
                  `
                  return mcpResponse({
                    success: true,
                    data: {
                      check_in_id: blockedCheckin.id,
                      step_status: step.status, // unchanged — step did NOT complete
                      gate_blocked: true,
                      block_reason: decision.block_reason,
                      required_total: decision.required_total,
                      required_passed: decision.required_passed,
                      required_failed: decision.required_failed,
                      required_missing: decision.required_missing,
                      affected_surfaces: affected.map(s => ({
                        id: s.id,
                        canonical_id: s.canonical_id,
                        kind: s.kind,
                      })),
                      required_validators: required.map(r => ({
                        contract_id: r.contract_id,
                        validator_tool: r.validator_tool,
                        surface_canonical_id: r.surface_canonical_id,
                        surface_kind: r.surface_kind,
                        required: r.required,
                        invoke_args: r.invoke_args,
                        description: r.description,
                      })),
                      next_actions: decision.next_actions,
                    },
                  })
                }
                // Gate allowed — fall through to normal completion flow.
                // Validation results (passing) are recorded in the check-in payload below.
              }
            }
          }

          // Insert check-in event
          const [checkin] = await sql`
            INSERT INTO work_order_check_ins (step_id, work_order_id, event_type, message, payload, by_type, by_id, user_id)
            VALUES (${step_id}::uuid, ${work_order_id}::uuid, ${event_type}, ${message ?? null},
                    ${JSON.stringify({ ...(payload ?? {}), ...(validation_results ? { validation_results } : {}) })}::jsonb, 'agent', ${step.claimed_by_id ?? "mcp"}, ${userId})
            RETURNING id
          `

          let newStepStatus = step.status
          const promotedSteps: unknown[] = []
          let priorArt: unknown[] = []

          if (event_type === "completion") {
            // Mark step complete
            await sql`
              UPDATE work_order_steps
              SET status = 'completed', completed_at = ${now}, updated_at = ${now},
                  outcome_summary = ${outcome_summary ?? null},
                  outcome_artifacts = ${JSON.stringify(outcome_artifacts ?? [])}::jsonb
              WHERE id = ${step_id}::uuid
            `
            newStepStatus = "completed"

            // Promote steps whose prerequisites are now all completed
            const pendingSteps = await sql`
              SELECT s.id, s.prerequisites, s.title
              FROM work_order_steps s
              WHERE s.work_order_id = ${work_order_id}::uuid AND s.status = 'pending'
            `

            for (const pending of pendingSteps) {
              const prereqIds: string[] = Array.isArray(pending.prerequisites) ? pending.prerequisites : []
              if (prereqIds.length === 0) continue

              const completedPrereqs = await sql`
                SELECT COUNT(*)::int AS n FROM work_order_steps
                WHERE id = ANY(${prereqIds}::uuid[]) AND status = 'completed'
              `
              if (completedPrereqs[0].n === prereqIds.length) {
                await sql`UPDATE work_order_steps SET status = 'ready', updated_at = ${now} WHERE id = ${pending.id}::uuid`
                promotedSteps.push({ id: pending.id, title: pending.title, new_status: "ready" })
              }
            }

            // Check if work order is fully complete
            const remaining = await sql`
              SELECT COUNT(*)::int AS n FROM work_order_steps
              WHERE work_order_id = ${work_order_id}::uuid AND status NOT IN ('completed', 'skipped')
            `
            if (remaining[0].n === 0) {
              await sql`UPDATE work_orders SET status = 'completed', completed_at = ${now}, updated_at = ${now} WHERE id = ${work_order_id}::uuid`
            }
          } else if (event_type === "failure" || event_type === "blocker") {
            // Mark step with appropriate status
            const targetStatus = event_type === "failure" ? "failed" : "blocked"
            await sql`
              UPDATE work_order_steps
              SET status = ${targetStatus}, updated_at = ${now},
                  blocked_reason = ${message ?? null},
                  outcome_summary = ${outcome_summary ?? null}
              WHERE id = ${step_id}::uuid
            `
            newStepStatus = targetStatus

            // Prior-art lookup: find matching attempted_solutions
            priorArt = await sql`
              SELECT id, entity_type, entity_id, approach, outcome, failure_mode, root_cause, lessons_learned, prevention_strategy, tried_at
              FROM attempted_solutions
              WHERE deleted_at IS NULL AND user_id = ${userId}
                AND (entity_type = 'work_order_step' OR entity_type = ${step.step_type ?? "task"})
                AND approach ILIKE ${`%${(step.title as string).split(" ").slice(0, 3).join(" ")}%`}
              ORDER BY tried_at DESC
              LIMIT 5
            `
          } else if (event_type === "progress" || event_type === "retry") {
            await sql`UPDATE work_order_steps SET status = 'in_progress', updated_at = ${now} WHERE id = ${step_id}::uuid`
            newStepStatus = "in_progress"
          } else if (event_type === "release") {
            // Return the step to the pool: clear the claim and any blocker so it can be re-claimed
            await sql`
              UPDATE work_order_steps
              SET status = 'ready', claimed_by_type = NULL, claimed_by_id = NULL, claimed_at = NULL,
                  blocked_reason = NULL, updated_at = ${now}
              WHERE id = ${step_id}::uuid
            `
            newStepStatus = "ready"
          }

          // Build next_actions per event type — the agent's "go back" contract
          const nextActions: string[] = []
          if (event_type === "completion") {
            if (promotedSteps.length > 0) {
              nextActions.push(
                `${promotedSteps.length} downstream step(s) just promoted to 'ready'. Call work_order_claim_step on one to continue, OR release this work order for another agent to claim.`
              )
            } else {
              nextActions.push(
                `No more steps were promoted. Check if work_order is now 'completed' (auto-set if all steps done) — if yes, optionally POST /api/work-orders/${work_order_id}/mark-implemented to bump source-template counters + auto-close addressed feedback.`
              )
            }
            nextActions.push(
              `Call record_spec_outcome with outcome:'success' so the library learns. Include spec_source_type='feature_template' if work_order came from one.`
            )
          } else if (event_type === "failure") {
            nextActions.push(
              `MANDATORY: call record_attempt({ entity_type:'work_order_step', entity_id:'${step_id}', approach:'<what you tried>', outcome:'failed', failure_mode:'<how>', root_cause:'<why>', lessons_learned:'<what next agent should know>', prevention_strategy:'<optional>' }) so this failure is captured for the next agent's prior-art lookup.`
            )
            nextActions.push(
              `Then call record_spec_outcome with outcome:'failure' to bump failure_count on the source template/skill.`
            )
            if (priorArt.length > 0) {
              nextActions.push(
                `${priorArt.length} prior attempt(s) returned in prior_art[] — read them; the failure_mode/root_cause may match yours.`
              )
            }
          } else if (event_type === "blocker") {
            nextActions.push(
              `Step status is now 'blocked'. To unblock: (a) resolve the blocker out-of-band and call work_order_check_in('release') to return it to 'ready', OR (b) call work_order_check_in('failure') if it is truly unrecoverable.`
            )
            if (priorArt.length > 0) {
              nextActions.push(
                `${priorArt.length} prior_art entry(ies) returned — read the lessons_learned + prevention_strategy fields BEFORE making your next move.`
              )
            } else {
              nextActions.push(
                `No prior_art found for this blocker — once resolved, record_attempt({ outcome:'inconclusive' or 'failed' }) with what you tried so the next agent benefits.`
              )
            }
          } else if (event_type === "progress" || event_type === "retry") {
            nextActions.push(
              `Continue working. Check in again at next milestone, OR call work_order_check_in('completion'|'failure'|'blocker') when state changes.`
            )
          } else if (event_type === "release") {
            nextActions.push(
              `Step claim released — status back to 'ready'. Another agent (or you later) can call work_order_claim_step on it again.`
            )
          }

          return mcpResponse({
            success: true,
            data: {
              check_in_id: checkin.id,
              step_status: newStepStatus,
              promoted_steps: promotedSteps,
              ...(priorArt.length > 0 ? { prior_art: priorArt } : {}),
              next_actions: nextActions,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // TIER 3: REFLECTION — Score, audit, learn
    // ==========================================

    server.tool(
      "record_spec_outcome",
      "Record an outcome for a spec_application (skill/template/protocol applied to an entity). Increments the source spec's counters.",
      {
        spec_source_type: z.enum(["skill", "feature_template", "protocol"]).describe("Type of spec that was applied"),
        spec_source_id: z.string().describe("UUID of the spec (skill, feature_template, or protocol)"),
        applied_to_type: z.string().describe("Entity type the spec was applied to (e.g. 'work_order', 'work_order_step')"),
        applied_to_id: z.string().describe("UUID of the entity the spec was applied to"),
        outcome: z.enum(["success", "failure", "partial", "abandoned"]).describe("Outcome of the application"),
        notes: z.string().optional().describe("Optional notes on the outcome"),
      },
      async ({ spec_source_type, spec_source_id, applied_to_type, applied_to_id, outcome, notes }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Get spec version
          // sql.unsafe() returns a SQL fragment for safe interpolation of the table name
          const table = spec_source_type === "skill" ? "skills" : spec_source_type === "feature_template" ? "feature_templates" : "protocols"
          const tableFragment = sql.unsafe(table)
          const specRows = await sql`SELECT version FROM ${tableFragment} WHERE id = ${spec_source_id}::uuid AND user_id = ${userId}::uuid`
          const spec = specRows[0]
          if (!spec) return mcpError(`${spec_source_type} not found or access denied`)

          const now = new Date().toISOString()

          // Insert spec_application
          const [row] = await sql`
            INSERT INTO spec_applications (
              spec_source_type, spec_source_id, spec_source_version,
              applied_to_type, applied_to_id, outcome, outcome_notes, outcome_recorded_at,
              user_id, metadata
            ) VALUES (
              ${spec_source_type}, ${spec_source_id}::uuid, ${spec.version},
              ${applied_to_type}, ${applied_to_id}::uuid, ${outcome}, ${notes ?? null}, ${now},
              ${userId}, ${JSON.stringify({ envelope_origin: "mcp_record_spec_outcome" })}::jsonb
            )
            RETURNING id, outcome, created_at
          `

          // Increment counters on the source spec
          const isSuccess = outcome === "success"
          const isFailure = outcome === "failure"
          await sql`
            UPDATE ${tableFragment}
               SET usage_count = usage_count + 1,
                   success_count = success_count + ${isSuccess ? 1 : 0},
                   failure_count = failure_count + ${isFailure ? 1 : 0},
                   last_used_at = NOW()
             WHERE id = ${spec_source_id}::uuid
          `

          return mcpResponse({ success: true, data: { recorded: true, spec_application: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "score_template",
      "Return outcome scoring for a feature_template (usage, success, failure counts and recent spec_applications).",
      {
        feature_template_id: z.string().describe("Feature template UUID"),
      },
      async ({ feature_template_id }) => {
        try {
          const userId = getMcpUserId()

          const [tmpl] = await sql`
            SELECT id, name, title, usage_count, success_count, failure_count, last_used_at
            FROM feature_templates
            WHERE id = ${feature_template_id}::uuid AND deleted_at IS NULL
              AND (user_id = ${userId} OR visibility IN ('public'))
          `
          if (!tmpl) return mcpError("Feature template not found or access denied")

          const successRate = tmpl.usage_count > 0
            ? (tmpl.success_count as number) / (tmpl.usage_count as number)
            : null

          const recentOutcomes = await sql`
            SELECT id, outcome, outcome_notes, applied_to_type, applied_at
            FROM spec_applications
            WHERE spec_source_type = 'feature_template' AND spec_source_id = ${feature_template_id}::uuid
            ORDER BY applied_at DESC
            LIMIT 10
          `

          return mcpResponse({
            success: true,
            data: {
              id: tmpl.id,
              name: tmpl.name,
              title: tmpl.title,
              usage_count: tmpl.usage_count,
              success_count: tmpl.success_count,
              failure_count: tmpl.failure_count,
              success_rate: successRate,
              last_used_at: tmpl.last_used_at,
              recent_outcomes: recentOutcomes,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "score_prompt",
      "Return outcome scoring for a prompt from the prompt_outcomes materialized view. Refreshes the view if stale.",
      {
        prompt_id: z.string().describe("Prompt UUID"),
        refresh: z.boolean().optional().describe("Force REFRESH MATERIALIZED VIEW CONCURRENTLY before reading (default: false)"),
      },
      async ({ prompt_id, refresh }) => {
        try {
          const userId = getMcpUserId()

          if (refresh) {
            await sql`REFRESH MATERIALIZED VIEW CONCURRENTLY prompt_outcomes`
          }

          const [row] = await sql`
            SELECT po.*, p.body, p.purpose, p.status, p.applies_to_types, p.trigger_event
            FROM prompt_outcomes po
            JOIN prompts p ON p.id = po.prompt_id
            WHERE po.prompt_id = ${prompt_id}::uuid
              AND p.user_id = ${userId}
          `

          if (!row) return mcpError("Prompt not found or not accessible (may be private to another user)")

          return mcpResponse({
            success: true,
            data: {
              prompt_id: row.prompt_id,
              name: row.name,
              purpose: row.purpose,
              trigger_event: row.trigger_event,
              version: row.version,
              fire_count: row.fire_count,
              helpful_count: row.helpful_count,
              unhelpful_count: row.unhelpful_count,
              failure_count: row.failure_count,
              pending_count: row.pending_count,
              helpfulness_rate: row.helpfulness_rate,
              last_fired_at: row.last_fired_at,
              status: row.status,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "audit_5wh",
      "Audit 5W+H envelope coverage. Scope: summary (all tables), tables (per-table breakdown), or entity (single entity).",
      {
        scope: z.enum(["summary", "tables", "entity"]).describe("Audit scope"),
        table: z.string().optional().describe("Required when scope='tables' to drill into a specific table"),
        entity_type: z.string().optional().describe("Required when scope='entity'"),
        entity_id: z.string().optional().describe("Required when scope='entity'"),
      },
      async ({ scope, table, entity_type, entity_id }) => {
        try {
          const userId = getMcpUserId()

          if (scope === "entity") {
            if (!entity_type || !entity_id) return mcpError("entity_type and entity_id required for entity scope")

            const lookup = await fetchEntityEnvelope(entity_type, entity_id, userId)
            if (!lookup.ok) {
              return mcpError(
                lookup.reason === "unknown_type"
                  ? `Unknown entity_type: ${entity_type}. Known types: ${lookup.knownTypes.join(", ")}`
                  : `${entity_type} not found`
              )
            }

            const envelope = lookup.envelope
            if (!envelope || Object.keys(envelope as object).length === 0) {
              return mcpResponse({ success: true, data: { envelope: null, score: 0, filled: [], empty: [], note: "No envelope" } })
            }

            const { auditCompleteness, validateEnvelope } = await import("@/lib/validation/documentation-5wh")
            try {
              const parsed = validateEnvelope(envelope)
              const audit = auditCompleteness(parsed)
              return mcpResponse({ success: true, data: audit })
            } catch {
              return mcpResponse({ success: true, data: { score: 0, filled: [], empty: [], note: "Invalid envelope" } })
            }
          }

          if (scope === "tables") {
            const targetTable = table
            if (!targetTable) return mcpError("table param required for tables scope")

            // targetTable reaches a SQL identifier position, where values cannot be
            // parameterized. Only an exact allowlist match may be interpolated.
            if (!isAuditableEnvelopeTable(targetTable)) {
              return mcpError(
                `Unknown table: ${targetTable}. Auditable tables: ${AUDITABLE_ENVELOPE_TABLES.join(", ")}`
              )
            }

            const targetFragment = sql.unsafe(targetTable)
            const rows = await sql`
              SELECT COUNT(*)::int AS total,
                     COUNT(*) FILTER (WHERE documentation_5wh != '{}'::jsonb)::int AS with_envelope,
                     COUNT(*) FILTER (WHERE documentation_5wh = '{}'::jsonb)::int AS empty_envelope,
                     COUNT(*) FILTER (WHERE documentation_5wh->'why'->>'rationale' IS NOT NULL AND documentation_5wh->'why'->>'rationale' != '')::int AS with_rationale
              FROM ${targetFragment} WHERE user_id = ${userId}::uuid
            `

            return mcpResponse({ success: true, data: { table: targetTable, ...rows[0] } })
          }

          // summary scope — aggregate across key tables
          // Derived from the envelope source map so new entity types are covered
          // automatically — the previous hardcoded list silently omitted ideas,
          // todos, projects and decisions from every coverage audit.
          const summaryTables = AUDITABLE_ENVELOPE_TABLES
          const summaryRows = await Promise.all(
            summaryTables.map(async (t) => {
              try {
                const tFragment = sql.unsafe(t)
                const r = await sql`
                  SELECT COUNT(*)::int AS total,
                         COUNT(*) FILTER (WHERE documentation_5wh != '{}'::jsonb)::int AS with_envelope
                  FROM ${tFragment} WHERE user_id = ${userId}::uuid
                `
                return { table: t, total: (r[0]?.total as number) ?? 0, with_envelope: (r[0]?.with_envelope as number) ?? 0 }
              } catch {
                return { table: t, total: 0, with_envelope: 0, error: "table not accessible" }
              }
            })
          )

          const total = summaryRows.reduce((s, r) => s + r.total, 0)
          const covered = summaryRows.reduce((s, r) => s + r.with_envelope, 0)

          return mcpResponse({
            success: true,
            data: {
              total_entities: total,
              covered_entities: covered,
              coverage_pct: total > 0 ? Math.round((covered / total) * 100) : 0,
              by_table: summaryRows,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "record_prompt_fire",
      "Record that a prompt fired (prompt_fires row). Used by the check-in loop or by external agents self-reporting.",
      {
        prompt_id: z.string().describe("UUID of the prompt that fired"),
        fired_for_type: z.string().describe("Entity type the prompt fired for (e.g. 'work_order_step', 'work_order')"),
        fired_for_id: z.string().describe("UUID of the entity the prompt fired for"),
        trigger_event: z.string().describe("Event that triggered the prompt"),
        check_in_id: z.string().optional().describe("UUID of the work_order_check_in that caused this fire"),
        outcome: z.enum(["pending", "helpful", "unhelpful", "caused_failure", "unscored"]).optional().describe("Outcome (default: pending — score later)"),
        outcome_notes: z.string().optional().describe("Notes on outcome"),
      },
      async ({ prompt_id, fired_for_type, fired_for_id, trigger_event, check_in_id, outcome, outcome_notes }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          // Get prompt version
          const [prompt] = await sql`
            SELECT id, version FROM prompts
            WHERE id = ${prompt_id}::uuid AND deleted_at IS NULL
              AND (user_id = ${userId} OR visibility IN ('public'))
          `
          if (!prompt) return mcpError("Prompt not found or access denied")

          const now = new Date().toISOString()
          const recordedOutcome = outcome ?? "pending"

          const checkinUuid = check_in_id ?? null
          const [row] = await sql`
            INSERT INTO prompt_fires (
              prompt_id, prompt_version, fired_for_type, fired_for_id, trigger_event,
              check_in_id, outcome, outcome_notes, outcome_recorded_at,
              user_id, fired_at
            ) VALUES (
              ${prompt_id}::uuid, ${prompt.version}, ${fired_for_type}, ${fired_for_id}::uuid, ${trigger_event},
              ${checkinUuid}::uuid,
              ${recordedOutcome},
              ${outcome_notes ?? null},
              ${recordedOutcome !== "pending" ? now : null},
              ${userId}, ${now}
            )
            RETURNING id, outcome, fired_at
          `

          // Bump prompt fire_count
          await sql`UPDATE prompts SET fire_count = fire_count + 1, last_fired_at = ${now} WHERE id = ${prompt_id}::uuid`

          return mcpResponse({ success: true, data: { recorded: true, prompt_fire: row } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // IDEA H — Catalog-first surface map (Wave 2)
    // Agent-facing layer over surfaces + surface_dependencies + catalog_scan_events
    // Trust tiers: agent declarations > hash-on-write > targeted scan
    // Every query scoped to user_id via getMcpUserId()
    // ==========================================

    // ---- Inquiry tier (read-only) ----

    server.tool(
      "catalog_list",
      "List catalog surfaces for the current user with optional filters. Returns surfaces array, total, and per-kind/per-status summary.",
      {
        kind: z.string().optional().describe("Filter by surface kind (e.g. 'api_route', 'mcp_tool', 'db_table'). Must be a SURFACE_KINDS value."),
        project_id: z.string().optional().describe("Filter to a specific project UUID"),
        status: z.enum(["fresh", "needs_revalidation", "stale", "deprecated"]).optional().describe("Filter by surface status"),
        search: z.string().optional().describe("Case-insensitive substring match on canonical_id"),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows to return (default 50, max 200)"),
      },
      async ({ kind, project_id, status, search, limit }) => {
        try {
          const userId = getMcpUserId()
          const effectiveLimit = Math.min(limit ?? 50, 200)

          const rows = await sql`
            SELECT id, canonical_id, kind, project_id, location, signature,
                   content_hash, status, auto_detected_by, last_verified_at,
                   last_verified_method, first_seen_commit_sha, last_seen_commit_sha,
                   created_at, updated_at, metadata
            FROM surfaces
            WHERE user_id = ${userId}
              AND deleted_at IS NULL
              ${kind ? sql`AND kind = ${kind}` : sql``}
              ${project_id ? sql`AND project_id = ${project_id}::uuid` : sql``}
              ${status ? sql`AND status = ${status}` : sql``}
              ${search ? sql`AND canonical_id ILIKE ${"%" + search + "%"}` : sql``}
            ORDER BY updated_at DESC
            LIMIT ${effectiveLimit}
          `

          // Count totals + summaries
          const countRows = await sql`
            SELECT kind, status, COUNT(*)::int AS cnt
            FROM surfaces
            WHERE user_id = ${userId}
              AND deleted_at IS NULL
              ${kind ? sql`AND kind = ${kind}` : sql``}
              ${project_id ? sql`AND project_id = ${project_id}::uuid` : sql``}
              ${status ? sql`AND status = ${status}` : sql``}
              ${search ? sql`AND canonical_id ILIKE ${"%" + search + "%"}` : sql``}
            GROUP BY kind, status
          `

          const byKind: Record<string, number> = {}
          const byStatus: Record<string, number> = {}
          let total = 0
          for (const r of countRows) {
            const k = r.kind as string
            const s = r.status as string
            const c = r.cnt as number
            byKind[k] = (byKind[k] ?? 0) + c
            byStatus[s] = (byStatus[s] ?? 0) + c
            total += c
          }

          return mcpResponse({
            success: true,
            data: {
              surfaces: rows,
              total,
              summary: { by_kind: byKind, by_status: byStatus },
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "catalog_search",
      "Full-text-ish search across canonical_id, signature, and location of catalog surfaces. Returns matches with a snippet showing the matched substring in context.",
      {
        query: z.string().describe("Search term — matched against canonical_id, signature::text, and location::text (ILIKE)"),
        kinds: z.array(z.string()).optional().describe("Restrict search to these surface kinds"),
        limit: z.number().int().min(1).max(100).optional().describe("Max results (default 25)"),
      },
      async ({ query, kinds, limit }) => {
        try {
          const userId = getMcpUserId()
          const effectiveLimit = Math.min(limit ?? 25, 100)
          const pattern = "%" + query + "%"

          const rows = await sql`
            SELECT id, canonical_id, kind, status, location, signature,
                   last_verified_at, updated_at
            FROM surfaces
            WHERE user_id = ${userId}
              AND deleted_at IS NULL
              AND (
                canonical_id ILIKE ${pattern}
                OR signature::text ILIKE ${pattern}
                OR location::text ILIKE ${pattern}
              )
              ${kinds && kinds.length > 0 ? sql`AND kind = ANY(${kinds})` : sql``}
            ORDER BY updated_at DESC
            LIMIT ${effectiveLimit}
          `

          // Compute snippet: find the matched substring with ±40 char context
          const matches = rows.map((row) => {
            const candidates = [
              row.canonical_id as string,
              JSON.stringify(row.signature),
              JSON.stringify(row.location),
            ]
            let snippet = ""
            for (const candidate of candidates) {
              if (!candidate) continue
              const idx = candidate.toLowerCase().indexOf(query.toLowerCase())
              if (idx !== -1) {
                const start = Math.max(0, idx - 40)
                const end = Math.min(candidate.length, idx + query.length + 40)
                snippet = (start > 0 ? "…" : "") + candidate.slice(start, end) + (end < candidate.length ? "…" : "")
                break
              }
            }
            return { surface: row, snippet }
          })

          return mcpResponse({ success: true, data: { matches } })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "catalog_get",
      "Get a single surface by UUID or canonical_id, including its incoming and outgoing dependencies.",
      {
        canonical_id_or_id: z.string().describe("Either the UUID (uuid format) or the canonical_id string of the surface"),
      },
      async ({ canonical_id_or_id }) => {
        try {
          const userId = getMcpUserId()

          // Try UUID first, then canonical_id
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonical_id_or_id)

          const surfaceRows = isUuid
            ? await sql`SELECT * FROM surfaces WHERE id = ${canonical_id_or_id}::uuid AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`
            : await sql`SELECT * FROM surfaces WHERE canonical_id = ${canonical_id_or_id} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`

          if (!surfaceRows[0]) return mcpError("Surface not found")
          const surface = surfaceRows[0]

          // Outgoing deps (this surface → others)
          const outgoing = await sql`
            SELECT sd.*, s.canonical_id AS to_canonical_id, s.kind AS to_kind, s.status AS to_status
            FROM surface_dependencies sd
            JOIN surfaces s ON s.id = sd.to_surface_id
            WHERE sd.from_surface_id = ${surface.id}::uuid
              AND sd.user_id = ${userId}
              AND sd.deleted_at IS NULL
          `

          // Incoming deps (others → this surface)
          const incoming = await sql`
            SELECT sd.*, s.canonical_id AS from_canonical_id, s.kind AS from_kind, s.status AS from_status
            FROM surface_dependencies sd
            JOIN surfaces s ON s.id = sd.from_surface_id
            WHERE sd.to_surface_id = ${surface.id}::uuid
              AND sd.user_id = ${userId}
              AND sd.deleted_at IS NULL
          `

          // Validate envelope presence
          const envelope = surface.documentation_5wh
          const envelopeValid = !!(envelope && typeof envelope === "object" && Object.keys(envelope as object).length > 0)

          return mcpResponse({
            success: true,
            data: {
              surface,
              envelope_valid: envelopeValid,
              outgoing_dependencies: outgoing,
              incoming_dependencies: incoming,
              counts: { outgoing: outgoing.length, incoming: incoming.length },
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "catalog_get_dependents",
      "Get all surfaces that depend on a given surface within k hops (BFS over the reverse-dependency graph). Uses graph.findDependents().",
      {
        canonical_id_or_id: z.string().describe("UUID or canonical_id of the surface to start from"),
        hops: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("Max hops (1=direct consumers only, 2=default, 3=transitive)"),
      },
      async ({ canonical_id_or_id, hops }) => {
        try {
          const userId = getMcpUserId()
          const effectiveHops = (hops ?? 2) as 1 | 2 | 3

          // Resolve surface
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonical_id_or_id)
          const surfaceRows = isUuid
            ? await sql`SELECT id, canonical_id, kind FROM surfaces WHERE id = ${canonical_id_or_id}::uuid AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`
            : await sql`SELECT id, canonical_id, kind FROM surfaces WHERE canonical_id = ${canonical_id_or_id} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`

          if (!surfaceRows[0]) return mcpError("Surface not found")
          const surface = surfaceRows[0]

          // Fetch all deps for user
          const deps = await sql`
            SELECT from_surface_id, to_surface_id, kind, confidence
            FROM surface_dependencies
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          const { findDependents } = await import("@/lib/catalog/graph")

          // graph.findDependents operates on canonical_ids; we have UUID-based deps.
          // Build a mapping uuid → canonical_id for all surfaces referenced in deps.
          const referencedIds = new Set<string>()
          for (const d of deps) {
            referencedIds.add(d.from_surface_id as string)
            referencedIds.add(d.to_surface_id as string)
          }
          const idList = Array.from(referencedIds)
          const surfaceMapRows = idList.length > 0
            ? await sql`SELECT id, canonical_id, kind FROM surfaces WHERE id = ANY(${idList}::uuid[]) AND user_id = ${userId}`
            : []
          const uuidToCanonical = new Map<string, { canonical_id: string; kind: string }>()
          for (const r of surfaceMapRows) {
            uuidToCanonical.set(r.id as string, { canonical_id: r.canonical_id as string, kind: r.kind as string })
          }

          // Convert deps to canonical_id form for graph functions
          const canonicalDeps = deps.map((d) => ({
            from_canonical_id: uuidToCanonical.get(d.from_surface_id as string)?.canonical_id ?? (d.from_surface_id as string),
            to_canonical_id: uuidToCanonical.get(d.to_surface_id as string)?.canonical_id ?? (d.to_surface_id as string),
            confidence: d.confidence as number,
          }))

          const dependents = findDependents(surface.canonical_id as string, canonicalDeps, effectiveHops)

          // Enrich results with surface metadata
          const dependentCanonicalIds = dependents.map((d) => d.surface_id)
          const enrichedRows = dependentCanonicalIds.length > 0
            ? await sql`SELECT id, canonical_id, kind, status FROM surfaces WHERE canonical_id = ANY(${dependentCanonicalIds}) AND user_id = ${userId} AND deleted_at IS NULL`
            : []
          const enrichMap = new Map<string, { id: string; kind: string; status: string }>()
          for (const r of enrichedRows) {
            enrichMap.set(r.canonical_id as string, { id: r.id as string, kind: r.kind as string, status: r.status as string })
          }

          const result = dependents.map((d) => ({
            surface_id: enrichMap.get(d.surface_id)?.id ?? d.surface_id,
            canonical_id: d.surface_id,
            kind: enrichMap.get(d.surface_id)?.kind ?? null,
            status: enrichMap.get(d.surface_id)?.status ?? null,
            distance: d.distance,
            via: d.via,
          }))

          return mcpResponse({
            success: true,
            data: {
              start: { id: surface.id, canonical_id: surface.canonical_id, kind: surface.kind },
              dependents: result,
              total: result.length,
              hops: effectiveHops,
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "list_stale_surfaces",
      "List surfaces flagged for revalidation (the operator's 'what do I need to look at?' view). Returns surfaces ordered by oldest last_verified_at first.",
      {
        status: z.enum(["needs_revalidation", "stale"]).optional().describe("Status filter (default: needs_revalidation)"),
        kind: z.string().optional().describe("Filter by surface kind"),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows (default 50)"),
      },
      async ({ status, kind, limit }) => {
        try {
          const userId = getMcpUserId()
          const effectiveStatus = status ?? "needs_revalidation"
          const effectiveLimit = Math.min(limit ?? 50, 200)

          const rows = await sql`
            SELECT id, canonical_id, kind, status, last_verified_at, last_verified_method,
                   auto_detected_by, project_id, updated_at, metadata
            FROM surfaces
            WHERE user_id = ${userId}
              AND deleted_at IS NULL
              AND status = ${effectiveStatus}
              ${kind ? sql`AND kind = ${kind}` : sql``}
            ORDER BY last_verified_at ASC NULLS FIRST
            LIMIT ${effectiveLimit}
          `

          const countRow = await sql`
            SELECT COUNT(*)::int AS cnt, MIN(last_verified_at) AS oldest
            FROM surfaces
            WHERE user_id = ${userId}
              AND deleted_at IS NULL
              AND status = ${effectiveStatus}
              ${kind ? sql`AND kind = ${kind}` : sql``}
          `

          return mcpResponse({
            success: true,
            data: {
              surfaces: rows,
              total: countRow[0]?.cnt ?? 0,
              oldest_last_verified_at: countRow[0]?.oldest ?? null,
              next_actions: [
                "Call catalog_scan_now({ scope: 'targeted', files: [<file_path>] }) to re-scan specific files",
                "Call mark_stale to flag additional surfaces for review",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ---- Admin tier (write — agent declarations) ----

    server.tool(
      "register_surface",
      "Declare a new surface in the catalog (agent-declaration path — highest trust). Compute content_hash from signature and INSERT. On UNIQUE conflict returns 409 with the existing surface id so agent can PATCH instead.",
      {
        canonical_id: z.string().describe("Stable human-readable ID (e.g. 'route:GET /api/skills', 'db:skills', 'tool:catalog_list')"),
        kind: z.string().describe("Surface kind — must be a SURFACE_KINDS value"),
        project_id: z.string().optional().describe("Optional project UUID scope"),
        location: z.record(z.string(), z.unknown()).optional().describe("Location descriptor (file_path, line_start, url_pattern, table_name, etc.)"),
        signature: z.record(z.string(), z.unknown()).optional().describe("Canonical signature for drift detection (shape varies by kind)"),
        first_seen_commit_sha: z.string().optional().describe("Git commit SHA where this surface first appeared"),
        rationale: z.string().describe("Why this surface exists — required for the 5W+H envelope"),
      },
      async ({ canonical_id, kind, project_id, location, signature, first_seen_commit_sha, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (project_id) {
            const roleError = await projectWriteRoleError(project_id)
            if (roleError) return mcpError(roleError)
          }

          const { SURFACE_KINDS } = await import("@/lib/catalog/types")
          if (!(SURFACE_KINDS as readonly string[]).includes(kind)) {
            return mcpError(`Invalid kind '${kind}'. Must be one of: ${SURFACE_KINDS.join(", ")}`)
          }

          const { computeContentHash } = await import("@/lib/catalog/hash")
          const contentHash = computeContentHash(signature ?? {})

          const { buildEnvelopeForWrite, envelopeForSql } = await import("@/lib/api/envelope-helpers")
          const envelopeResult = buildEnvelopeForWrite(
            { rationale, project_id: project_id ?? null },
            { userId, projectId: project_id },
            { type: "surface", title: canonical_id, summary: `${kind} surface: ${canonical_id}`, rationale },
            "legacy"
          )
          const envelopeSql = envelopeResult.ok ? envelopeForSql(envelopeResult.envelope) : "{}"

          const now = new Date().toISOString()

          // Check for existing surface with same canonical_id
          const existing = await sql`
            SELECT id, canonical_id, kind, status
            FROM surfaces
            WHERE canonical_id = ${canonical_id} AND user_id = ${userId} AND deleted_at IS NULL
            LIMIT 1
          `
          if (existing[0]) {
            return mcpResponse({
              success: false,
              data: {
                conflict: true,
                http_status: 409,
                existing_id: existing[0].id,
                existing_canonical_id: existing[0].canonical_id,
                existing_kind: existing[0].kind,
                existing_status: existing[0].status,
                message: "Surface already exists. Use PATCH /api/catalog/surfaces/:id to update, or call declare_dependency to link it.",
              },
            })
          }

          const [row] = await sql`
            INSERT INTO surfaces (
              canonical_id, kind, project_id, location, signature,
              content_hash, first_seen_commit_sha, last_seen_commit_sha,
              status, auto_detected_by, last_verified_at, last_verified_method,
              user_id, created_at, updated_at,
              documentation_5wh, metadata
            ) VALUES (
              ${canonical_id},
              ${kind},
              ${project_id ?? null},
              ${JSON.stringify(location ?? {})}::jsonb,
              ${JSON.stringify(signature ?? {})}::jsonb,
              ${contentHash},
              ${first_seen_commit_sha ?? null},
              ${first_seen_commit_sha ?? null},
              'fresh',
              'agent_artifact',
              ${now},
              'agent_artifact',
              ${userId},
              ${now},
              ${now},
              ${envelopeSql}::jsonb,
              ${JSON.stringify({ envelope_origin: "mcp_register_surface" })}::jsonb
            )
            RETURNING id, canonical_id, kind, status, content_hash, created_at
          `

          return mcpResponse({
            success: true,
            data: {
              created: true,
              surface: row,
              next_actions: [
                "Call declare_dependency to link this surface to others it depends on or is depended on by",
                "Call catalog_get({ canonical_id_or_id: '" + canonical_id + "' }) to see the full row",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "declare_dependency",
      "Declare a typed edge between two known surfaces (agent-declaration path). Resolves both surfaces by canonical_id or UUID, rejects self-loops, inserts the edge.",
      {
        from: z.string().describe("UUID or canonical_id of the source surface"),
        to: z.string().describe("UUID or canonical_id of the target surface"),
        kind: z.string().describe("Dependency kind — must be a DEPENDENCY_KINDS value (reads_from, writes_to, calls, renders, mounts_at, imports, extends, mirrors, gated_by, declares, fires_event, uses_env, integrates_with)"),
        confidence: z.number().min(0).max(1).optional().describe("Confidence score 0-1 (default 1.00 for agent declarations)"),
        rationale: z.string().describe("Why this dependency exists — required for the 5W+H envelope"),
      },
      async ({ from, to, kind, confidence, rationale }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const { DEPENDENCY_KINDS } = await import("@/lib/catalog/types")
          if (!(DEPENDENCY_KINDS as readonly string[]).includes(kind)) {
            return mcpError(`Invalid kind '${kind}'. Must be one of: ${DEPENDENCY_KINDS.join(", ")}`)
          }

          // Resolve both surfaces
          const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

          const [fromRows, toRows] = await Promise.all([
            isUuid(from)
              ? sql`SELECT id, canonical_id FROM surfaces WHERE id = ${from}::uuid AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`
              : sql`SELECT id, canonical_id FROM surfaces WHERE canonical_id = ${from} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`,
            isUuid(to)
              ? sql`SELECT id, canonical_id FROM surfaces WHERE id = ${to}::uuid AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`
              : sql`SELECT id, canonical_id FROM surfaces WHERE canonical_id = ${to} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`,
          ])

          if (!fromRows[0]) return mcpError(`Source surface not found: ${from}`)
          if (!toRows[0]) return mcpError(`Target surface not found: ${to}`)

          const fromSurface = fromRows[0]
          const toSurface = toRows[0]

          if (fromSurface.id === toSurface.id) return mcpError("Self-loops are not allowed: from and to resolve to the same surface")

          // Check for existing dep
          const existingDep = await sql`
            SELECT id FROM surface_dependencies
            WHERE from_surface_id = ${fromSurface.id}::uuid
              AND to_surface_id = ${toSurface.id}::uuid
              AND kind = ${kind}
              AND user_id = ${userId}
              AND deleted_at IS NULL
            LIMIT 1
          `
          if (existingDep[0]) {
            return mcpResponse({
              success: false,
              data: {
                conflict: true,
                http_status: 409,
                existing_id: existingDep[0].id,
                message: "Dependency already exists.",
              },
            })
          }

          const now = new Date().toISOString()
          const effectiveConfidence = confidence ?? 1.0

          const [row] = await sql`
            INSERT INTO surface_dependencies (
              from_surface_id, to_surface_id, kind, confidence,
              auto_detected_by, user_id, created_at, updated_at,
              documentation_5wh, metadata
            ) VALUES (
              ${fromSurface.id}::uuid,
              ${toSurface.id}::uuid,
              ${kind},
              ${effectiveConfidence},
              'agent_artifact',
              ${userId},
              ${now},
              ${now},
              ${JSON.stringify({ why: { rationale } })}::jsonb,
              ${JSON.stringify({ envelope_origin: "mcp_declare_dependency" })}::jsonb
            )
            RETURNING id, from_surface_id, to_surface_id, kind, confidence, created_at
          `

          return mcpResponse({
            success: true,
            data: {
              created: true,
              dependency: {
                ...row,
                from_canonical_id: fromSurface.canonical_id,
                to_canonical_id: toSurface.canonical_id,
              },
              next_actions: [
                "Call analyze_impact({ surface_canonical_ids: ['" + (fromSurface.canonical_id as string) + "'] }) to see the blast radius",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "mark_stale",
      "Flip a surface's status to needs_revalidation when an agent suspects drift but can't verify. Appends reason to metadata.stale_reasons[] and writes a catalog_scan_events row with scan_type='skipped'.",
      {
        canonical_id_or_id: z.string().describe("UUID or canonical_id of the surface to mark stale"),
        reason: z.string().describe("Why this surface might be out of date — appended to metadata.stale_reasons[]"),
      },
      async ({ canonical_id_or_id, reason }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonical_id_or_id)
          const surfaceRows = isUuid
            ? await sql`SELECT id, canonical_id, status FROM surfaces WHERE id = ${canonical_id_or_id}::uuid AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`
            : await sql`SELECT id, canonical_id, status FROM surfaces WHERE canonical_id = ${canonical_id_or_id} AND user_id = ${userId} AND deleted_at IS NULL LIMIT 1`

          if (!surfaceRows[0]) return mcpError("Surface not found")
          const surface = surfaceRows[0]

          const now = new Date().toISOString()

          // Update status and append to stale_reasons via JSONB || operator
          await sql`
            UPDATE surfaces
            SET status = 'needs_revalidation',
                updated_at = ${now},
                metadata = metadata || jsonb_build_object('stale_reasons',
                  COALESCE(metadata->'stale_reasons', '[]'::jsonb) || ${JSON.stringify([reason])}::jsonb
                )
            WHERE id = ${surface.id}::uuid AND user_id = ${userId}
          `

          // Write a skipped catalog_scan_events row for observability
          const { logScanEvent } = await import("@/lib/catalog/audit-logger")
          const eventId = await logScanEvent({
            userId,
            scanType: "skipped",
            skipReason: reason,
            surfacesModified: [surface.id as string],
            triggeredBy: "agent_artifact_listener",
          })

          return mcpResponse({
            success: true,
            data: {
              marked: true,
              surface_id: surface.id,
              canonical_id: surface.canonical_id,
              current_status: "needs_revalidation",
              scan_event_id: eventId,
              next_actions: [
                "Call list_stale_surfaces() to see all surfaces pending revalidation",
                "Call catalog_scan_now({ scope: 'targeted', files: [<file_path>] }) to re-scan and clear stale status",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ---- Workflow tools ----

    server.tool(
      "catalog_scan_now",
      "Trigger a catalog scan manually (full or targeted). Calls the AST scanner, diffs against current DB state, applies inserts/updates/deprecations, and writes a catalog_scan_events audit row.",
      {
        scope: z.enum(["full", "targeted"]).describe("'full' scans the whole project tree; 'targeted' scans only the specified files"),
        files: z.array(z.string()).optional().describe("Relative file paths to scan — required when scope='targeted'"),
        project_root: z.string().optional().describe("Absolute path to the project root (default: process.cwd()). Must be the server's app root or a directory inside it; anything else is rejected."),
        commit_sha: z.string().optional().describe("Git commit SHA to stamp on scan surfaces"),
        branch: z.string().optional().describe("Branch name to stamp on scan surfaces"),
      },
      async ({ scope, files, project_root, commit_sha, branch }) => {
        try {
          requireMcpScope("write")
          const userId = getMcpUserId()

          if (scope === "targeted" && (!files || files.length === 0)) {
            return mcpError("scope='targeted' requires a non-empty 'files' array")
          }

          // The scan reads the server's own filesystem. Confine it to the
          // deployed app root (what the GitHub/Vercel webhooks scan); the
          // scanner itself then confines each file path to that root.
          const { resolveAllowedRoot } = await import("@/lib/catalog/confine")
          let projectRoot: string
          try {
            projectRoot = resolveAllowedRoot(project_root, [process.cwd()])
          } catch (rootError: unknown) {
            return mcpError(rootError instanceof Error ? rootError.message : "Invalid project_root")
          }
          const scanStart = Date.now()

          let scanResult
          let skipReason: string | null = null

          try {
            const { scanPaths } = await import("@/lib/catalog/scan")
            scanResult = await scanPaths({
              projectRoot,
              files: scope === "targeted" ? files : undefined,
              commitSha: commit_sha,
              branch,
            })
          } catch (scanError: unknown) {
            skipReason = scanError instanceof Error ? scanError.message : "Unknown scan error"
            const { logScanEvent } = await import("@/lib/catalog/audit-logger")
            const eventId = await logScanEvent({
              userId,
              scanType: "skipped",
              scannedFiles: files ?? [],
              skipReason,
              triggeredBy: "manual_mcp_call",
              scanDurationMs: Date.now() - scanStart,
            })
            return mcpError(`Scan failed: ${skipReason}. Audit event logged: ${eventId}`)
          }

          // Fetch existing surfaces for diff
          const existingSurfaces = await sql`
            SELECT id, canonical_id, kind, project_id, location, signature,
                   content_hash, status, auto_detected_by, last_verified_at,
                   last_verified_method, first_seen_commit_sha, last_seen_commit_sha,
                   deprecated_in_commit_sha, user_id, created_at, updated_at, deleted_at,
                   metadata, documentation_5wh
            FROM surfaces
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          const existingDeps = await sql`
            SELECT id, from_surface_id, to_surface_id, kind, confidence,
                   auto_detected_by, first_seen_commit_sha, last_seen_commit_sha,
                   deprecated_in_commit_sha, user_id, created_at, updated_at, deleted_at,
                   documentation_5wh, metadata
            FROM surface_dependencies
            WHERE user_id = ${userId} AND deleted_at IS NULL
          `

          const { diffScanAgainstCurrent } = await import("@/lib/catalog/persist")

          // Cast DB rows to the expected types
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const diff = diffScanAgainstCurrent({
            scanResult,
            existingSurfaces: existingSurfaces as any[],
            existingDependencies: existingDeps as any[],
          })

          const { computeContentHash } = await import("@/lib/catalog/hash")

          const now = new Date().toISOString()
          const autoDetectedBy = `scan_${scope}` as const
          const surfacesAdded: string[] = []
          const surfacesModified: string[] = []
          const surfacesRemoved: string[] = []

          // Apply inserts
          for (const detected of diff.surfacesToInsert) {
            const hash = computeContentHash(detected.signature)
            const [row] = await sql`
              INSERT INTO surfaces (
                canonical_id, kind, location, signature, content_hash,
                first_seen_commit_sha, last_seen_commit_sha,
                status, auto_detected_by, last_verified_at, last_verified_method,
                user_id, created_at, updated_at, documentation_5wh, metadata
              ) VALUES (
                ${detected.canonical_id}, ${detected.kind},
                ${JSON.stringify(detected.location ?? {})}::jsonb,
                ${JSON.stringify(detected.signature ?? {})}::jsonb,
                ${hash},
                ${commit_sha ?? null}, ${commit_sha ?? null},
                'needs_revalidation',
                ${autoDetectedBy},
                ${now}, ${autoDetectedBy},
                ${userId}, ${now}, ${now},
                '{}'::jsonb,
                ${JSON.stringify({ envelope_origin: "catalog_scan_now", scan_scope: scope })}::jsonb
              )
              ON CONFLICT (canonical_id, user_id) DO NOTHING
              RETURNING id
            `
            if (row) surfacesAdded.push(row.id as string)
          }

          // Apply updates
          for (const { existing_id, detected } of diff.surfacesToUpdate) {
            const hash = computeContentHash(detected.signature)
            await sql`
              UPDATE surfaces
              SET signature = ${JSON.stringify(detected.signature ?? {})}::jsonb,
                  content_hash = ${hash},
                  last_seen_commit_sha = ${commit_sha ?? null},
                  status = 'needs_revalidation',
                  auto_detected_by = ${autoDetectedBy},
                  last_verified_at = ${now},
                  last_verified_method = ${autoDetectedBy},
                  updated_at = ${now}
              WHERE id = ${existing_id}::uuid AND user_id = ${userId}
            `
            surfacesModified.push(existing_id)
          }

          // Apply deprecations (only for full scans — persist.ts already guards this)
          for (const surfaceId of diff.surfacesToDeprecate) {
            await sql`
              UPDATE surfaces
              SET status = 'deprecated',
                  deprecated_in_commit_sha = ${commit_sha ?? null},
                  deleted_at = ${now},
                  updated_at = ${now}
              WHERE id = ${surfaceId}::uuid AND user_id = ${userId}
            `
            surfacesRemoved.push(surfaceId)
          }

          // Insert detected dependencies (upsert via ON CONFLICT DO NOTHING)
          for (const dep of diff.dependenciesToInsert) {
            const fromRow = existingSurfaces.find((s) => (s as { canonical_id: string }).canonical_id === dep.from_canonical_id)
            const toRow = existingSurfaces.find((s) => (s as { canonical_id: string }).canonical_id === dep.to_canonical_id)
            if (!fromRow || !toRow) continue
            await sql`
              INSERT INTO surface_dependencies (
                from_surface_id, to_surface_id, kind, confidence,
                auto_detected_by, user_id, created_at, updated_at,
                documentation_5wh, metadata
              ) VALUES (
                ${(fromRow as { id: string }).id}::uuid,
                ${(toRow as { id: string }).id}::uuid,
                ${dep.kind},
                ${dep.confidence ?? 1.0},
                ${autoDetectedBy},
                ${userId}, ${now}, ${now},
                '{}'::jsonb,
                ${JSON.stringify({ scan_scope: scope })}::jsonb
              )
              ON CONFLICT DO NOTHING
            `
          }

          // Write audit event
          const { logScanEvent } = await import("@/lib/catalog/audit-logger")
          const eventId = await logScanEvent({
            userId,
            commitSha: commit_sha,
            branch,
            scanType: scope === "full" ? "full" : "targeted",
            scannedFiles: scanResult.scanned_files,
            surfacesAdded,
            surfacesModified,
            surfacesRemoved,
            scanDurationMs: Date.now() - scanStart,
            triggeredBy: "manual_mcp_call",
          })

          return mcpResponse({
            success: true,
            data: {
              scan_event_id: eventId,
              scan_type: scope,
              scanned_files_count: scanResult.scanned_files.length,
              surfaces_added: surfacesAdded.length,
              surfaces_modified: surfacesModified.length,
              surfaces_removed: surfacesRemoved.length,
              warnings: scanResult.warnings,
              next_actions: [
                "Call catalog_list({ status: 'needs_revalidation' }) to review modified surfaces",
                "Call list_stale_surfaces() for a prioritized view sorted by oldest last_verified_at",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "analyze_impact",
      "Given a list of surfaces being changed, return the full blast radius and any change conflicts. The centerpiece impact query: calls graph.calculateBlastRadius() and graph.detectChangeConflicts() over the user's catalog.",
      {
        surface_canonical_ids: z.array(z.string()).describe("canonical_ids of surfaces being changed (e.g. ['db:skills', 'route:GET /api/skills'])"),
        hops: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("Max dependency hops for blast radius (default 2)"),
      },
      async ({ surface_canonical_ids, hops }) => {
        try {
          const userId = getMcpUserId()
          const effectiveHops = (hops ?? 2) as 1 | 2 | 3

          if (!surface_canonical_ids || surface_canonical_ids.length === 0) {
            return mcpError("surface_canonical_ids must be a non-empty array")
          }

          // Resolve input canonical_ids to surface rows
          const inputRows = await sql`
            SELECT id, canonical_id, kind, status
            FROM surfaces
            WHERE canonical_id = ANY(${surface_canonical_ids})
              AND user_id = ${userId}
              AND deleted_at IS NULL
          `

          const notFound = surface_canonical_ids.filter((cid) => !inputRows.find((r) => r.canonical_id === cid))
          if (notFound.length > 0) {
            return mcpError(`Surface(s) not found in catalog: ${notFound.join(", ")}. Call register_surface first.`)
          }

          // Fetch all deps for user
          const allDeps = await sql`
            SELECT sd.from_surface_id, sd.to_surface_id, sd.kind, sd.confidence
            FROM surface_dependencies sd
            WHERE sd.user_id = ${userId} AND sd.deleted_at IS NULL
          `

          // Build uuid → canonical_id map for all referenced surfaces
          const referencedIds = new Set<string>()
          for (const d of allDeps) {
            referencedIds.add(d.from_surface_id as string)
            referencedIds.add(d.to_surface_id as string)
          }
          for (const r of inputRows) referencedIds.add(r.id as string)

          const idList = Array.from(referencedIds)
          const surfaceMapRows = idList.length > 0
            ? await sql`SELECT id, canonical_id, kind, status FROM surfaces WHERE id = ANY(${idList}::uuid[]) AND user_id = ${userId}`
            : []

          const uuidToSurface = new Map<string, { canonical_id: string; kind: string; status: string }>()
          const canonicalToUuid = new Map<string, string>()
          for (const r of surfaceMapRows) {
            uuidToSurface.set(r.id as string, { canonical_id: r.canonical_id as string, kind: r.kind as string, status: r.status as string })
            canonicalToUuid.set(r.canonical_id as string, r.id as string)
          }

          // Convert deps to canonical_id form for graph functions
          const canonicalDeps = allDeps.map((d) => ({
            from_canonical_id: uuidToSurface.get(d.from_surface_id as string)?.canonical_id ?? (d.from_surface_id as string),
            to_canonical_id: uuidToSurface.get(d.to_surface_id as string)?.canonical_id ?? (d.to_surface_id as string),
            confidence: d.confidence as number ?? 1.0,
          }))

          const { calculateBlastRadius, detectChangeConflicts, findDependents: findDependentsImpact } = await import("@/lib/catalog/graph")

          const blastRadius = calculateBlastRadius(surface_canonical_ids, canonicalDeps)
          const conflicts = detectChangeConflicts(surface_canonical_ids, canonicalDeps)

          // Enrich blast radius with surface metadata
          const allAffectedCanonicals = [...blastRadius.direct, ...blastRadius.transitive]
          const affectedRows = allAffectedCanonicals.length > 0
            ? await sql`SELECT id, canonical_id, kind, status FROM surfaces WHERE canonical_id = ANY(${allAffectedCanonicals}) AND user_id = ${userId} AND deleted_at IS NULL`
            : []
          const affectedMap = new Map<string, { id: string; kind: string; status: string }>()
          for (const r of affectedRows) {
            affectedMap.set(r.canonical_id as string, { id: r.id as string, kind: r.kind as string, status: r.status as string })
          }

          const enrichedDirect = blastRadius.direct.map((cid) => ({
            id: affectedMap.get(cid)?.id ?? null,
            canonical_id: cid,
            kind: affectedMap.get(cid)?.kind ?? null,
            status: affectedMap.get(cid)?.status ?? null,
          }))

          const enrichedTransitive = blastRadius.transitive.map((cid) => {
            // Compute distance by finding shortest path from any input surface
            let distance = 2
            for (const inputRow of inputRows) {
              const path = findDependentsImpact(inputRow.canonical_id as string, canonicalDeps, effectiveHops)
              const found = path.find((p) => p.surface_id === cid)
              if (found) { distance = found.distance; break }
            }
            return {
              id: affectedMap.get(cid)?.id ?? null,
              canonical_id: cid,
              kind: affectedMap.get(cid)?.kind ?? null,
              status: affectedMap.get(cid)?.status ?? null,
              distance,
            }
          })

          return mcpResponse({
            success: true,
            data: {
              inputs: inputRows.map((r) => ({ canonical_id: r.canonical_id, id: r.id, kind: r.kind })),
              blast_radius: {
                direct: enrichedDirect,
                transitive: enrichedTransitive,
                total: blastRadius.total,
                confidence_weighted_score: blastRadius.confidence_weighted_score,
              },
              conflicts: conflicts.map((c) => ({
                pair: c.pair,
                shared_dependents: c.shared_dependents.map((cid) => ({
                  canonical_id: cid,
                  id: affectedMap.get(cid)?.id ?? null,
                  kind: affectedMap.get(cid)?.kind ?? null,
                })),
              })),
              next_actions: [
                "Call catalog_get({ canonical_id_or_id: '<canonical_id>' }) for full details on any affected surface",
                "Call list_stale_surfaces() to see surfaces that may already need revalidation",
                blastRadius.total > 0
                  ? `High impact: ${blastRadius.total} surfaces affected. Call mark_stale on key dependents before shipping.`
                  : "Low impact change — no downstream surfaces found.",
              ],
            },
          })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    // ==========================================
    // AI usage limits — view and reset (lib/ai/spend-limits.ts, lib/rate-limit.ts)
    // Resets are platform-owner only: env PLANNER_ADMIN_USER_IDS (there is no
    // platform-admin role; project roles are per project). Every reset is
    // logged to limit_resets.
    // ==========================================
    server.tool(
      "get_ai_limits",
      "Show assistant usage limits: the per-user token budget for the current session window and the site-wide ceiling, tokens used, and when each window resets. Anyone sees their own; another user's needs platform-owner access.",
      {
        userId: z.string().optional().describe("User to inspect (platform owner only). Defaults to you."),
      },
      async ({ userId }) => {
        try {
          const me = getMcpUserId()
          const target = userId ?? me
          if (target !== me && !isPlatformAdmin(me)) {
            return mcpError("Only the platform owner can view another user's limits.")
          }
          return mcpResponse(await getAiLimitStatus(target))
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

    server.tool(
      "reset_ai_limits",
      "Platform owner only. Reset usage limits so they start fresh now. scope 'user' (needs identity: a userId, MCP API key id or IP), 'global' (site-wide AI ceiling), or 'all'. kind 'ai_tokens', 'rate' (request-rate counters) or 'all'. Logged.",
      {
        scope: z.enum(["user", "global", "all"]).optional().describe("Defaults to 'user' when identity is given, else 'all'"),
        identity: z.string().max(200).optional().describe("userId, API key id or IP (scope 'user' only)"),
        kind: z.enum(["ai_tokens", "rate", "all"]).optional().describe("Default 'all'"),
      },
      async ({ scope, identity, kind }) => {
        try {
          const me = getMcpUserId()
          if (!isPlatformAdmin(me)) {
            return mcpError("Only the platform owner can reset limits (PLANNER_ADMIN_USER_IDS).")
          }
          requireMcpScope("write")
          const result = await resetLimits({ scope, identity, kind }, { userId: me, via: "mcp:reset_ai_limits" })
          return mcpResponse({ reset: result })
        } catch (error: unknown) {
          return mcpError(error instanceof Error ? error.message : "Unknown error")
        }
      }
    )

  // Read-only catch-up and my-work tools for shared projects (lib/mcp/catchup-tools.ts).
  registerCatchupTools(server)
  // show_unit: point at a part of the screen (lib/mcp/ui-tools.ts), read-only.
  registerUiTools(server)
  // Flow-first planning: flows, branches, owner-approved merges, button checks (lib/mcp/flow-tools.ts)
  registerFlowTools(server)
  registerGateTools(server)
  registerPictureTools(server)
  registerMoveTools(server)
  // Direction: how the owner wants each kind of decision made (lib/mcp/direction-tools.ts)
  registerDirectionTools(server)
  registerQueueTools(server)
  // Pictures, code samples and code references a card carries (lib/mcp/card-ref-tools.ts)
  registerCardRefTools(server)
  registerBlockerTools(server)
  registerUpkeepTools(server)
  registerWorkChannelTools(server)
}
