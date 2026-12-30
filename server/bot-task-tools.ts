import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  BotIdSchema,
  BotTaskAcceptanceCriterionInputSchema,
  BotTaskDeliverableInputSchema,
  BotTaskIdSchema,
  BotTaskLinkKindSchema,
  BotTaskLinkRelationSchema,
  BotTaskPrioritySchema,
  BotTaskStatusSchema,
  countBotTaskPendingPermissions,
  type BotDefinition,
  type BotTaskStatus,
} from "../shared/contracts.js";
import type { BotStore } from "./bot-store.js";
import type { BotTaskService } from "./bot-task-service.js";

export interface BotTaskToolsOptions {
  bot: BotDefinition;
  botStore: BotStore;
  botTaskService: BotTaskService;
  sourceThreadId?: string | null;
  sourceAgentId?: string | null;
  disabledTools?: ReadonlySet<string>;
}

function toErrResult(err: unknown): { text: string; isError: true } {
  return {
    text: err instanceof Error ? err.message : String(err),
    isError: true,
  };
}

export function createBotTaskTools(options: BotTaskToolsOptions): AgentToolDefinition[] {
  const { bot, botStore, botTaskService, sourceThreadId, sourceAgentId, disabledTools } = options;
  const getLiveBot = () => botStore.getBot(bot.id) ?? bot;

  const listTool = defineAgentTool({
    name: "bot_task_list",
    title: "List Bot Tasks",
    description:
      'List structured tasks including factual runtime status and drift alerts. Defaults to the current thread\'s task tree ("thread") when running in a thread context (falls back to "mine" when no thread context exists). Pass scope="mine" for all tasks owned by this bot across threads, scope="related" for related cross-bot task trees, or scope="all" (read-only; denied by default unless guardrails.allowTaskListAll=true is explicitly set on the live bot) for cross-bot task listing. Optional threadId is only supported when scope is "thread" or omitted.',
    input: z.object({
      statuses: z.union([BotTaskStatusSchema, z.array(BotTaskStatusSchema).max(6)]).optional(),
      includeClosed: z.boolean().optional().default(false),
      scope: z.enum(["thread", "mine", "related", "all"]).optional(),
      threadId: z.string().trim().min(1).max(128).optional(),
      limit: z.number().int().min(1).max(50).optional().default(20),
    }),
    execute: async (input, context) => {
      try {
        let statuses: BotTaskStatus[] | undefined;
        if (input.statuses) {
          statuses = Array.isArray(input.statuses) ? input.statuses : [input.statuses];
        }
        const callerAgentId =
          sourceAgentId ??
          context.agent?.id ??
          (context as { agentId?: string | null }).agentId ??
          null;
        const res = await botTaskService.listTasksForBotToolWithMeta({
          bot: getLiveBot(),
          statuses,
          includeClosed: input.includeClosed,
          scope: input.scope,
          threadId: input.threadId,
          callerThreadId: sourceThreadId ?? null,
          callerAgentId,
          limit: input.limit,
          paseo: context.paseo as never,
        });
        const tasks = res.tasks;
        if (tasks.length === 0) {
          return {
            text: "No matching tasks found.",
            structuredContent: { tasks: [], scope: res.scope, threadId: res.threadId },
          };
        }
        const summary = tasks
          .map((t) => {
            let driftTag = "";
            if (t.driftState === "needs_review") {
              driftTag = " [NEEDS_REVIEW]";
            } else if (t.driftState === "pending_confirm") {
              driftTag = " [PENDING_CONFIRM]";
            }
            let execTag = "";
            if (t.executionSummary.activeCount > 0) {
              execTag = ` active=${t.executionSummary.activeCount}`;
            } else if (t.executionSummary.terminalCount > 0) {
              execTag = ` terminal=${t.executionSummary.terminalCount}`;
            }
            const permCount = countBotTaskPendingPermissions(t);
            const permTag = permCount > 0 ? ` pending_permissions=${permCount}` : "";
            return `- ${t.taskId} [${t.status}${driftTag}, ${t.priority}] ${t.title} (owner=${t.ownerBotId}${execTag}${permTag})`;
          })
          .join("\n");
        return {
          text: summary,
          structuredContent: { tasks, scope: res.scope, threadId: res.threadId },
        };
      } catch (err) {
        return toErrResult(err);
      }
    },
  });

  const getTool = defineAgentTool({
    name: "bot_task_get",
    title: "Get Bot Task Detail",
    description:
      "Read full details, unmet dependencies, linked agents/workspaces, deliverables, factual execution summary, and recent events for a task.",
    input: z.object({
      taskId: BotTaskIdSchema,
    }),
    execute: async (input, context) => {
      try {
        const detail = await botTaskService.getTaskForBotTool({
          bot: getLiveBot(),
          taskId: input.taskId,
          paseo: context.paseo as never,
        });
        return {
          text: JSON.stringify(detail, null, 2),
          structuredContent: detail,
        };
      } catch (err) {
        return toErrResult(err);
      }
    },
  });

  const createTool = defineAgentTool({
    name: "bot_task_create",
    title: "Create Bot Task",
    description:
      "Create a structured task for multi-step, deliverable-producing, or delegated work. Do NOT use for single-turn Q&A.",
    input: z.object({
      title: z.string().trim().min(1).max(160),
      summary: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Plain-language summary written for the user; keep technical details in deliverables.",
        ),
      status: BotTaskStatusSchema.optional().default("pending"),
      priority: BotTaskPrioritySchema.optional().default("normal"),
      ownerBotId: BotIdSchema.optional(),
      parentTaskId: BotTaskIdSchema.nullable().optional(),
      dependsOn: z.array(BotTaskIdSchema).max(20).optional(),
      openspecRef: z.string().trim().max(240).nullable().optional(),
      blockedReason: z.string().trim().max(500).nullable().optional(),
      acceptanceCriteria: z
        .array(BotTaskAcceptanceCriterionInputSchema)
        .max(20)
        .optional()
        .describe(
          "User-facing checklist written in plain language; put technical details in deliverables.",
        ),
    }),
    execute: async (input, context) => {
      try {
        const callerAgentId =
          sourceAgentId ??
          context.agent?.id ??
          (context as { agentId?: string | null }).agentId ??
          null;
        const task = await botTaskService.createTaskForBotTool({
          callerBot: getLiveBot(),
          title: input.title,
          summary: input.summary,
          status: input.status,
          priority: input.priority,
          ownerBotId: input.ownerBotId,
          parentTaskId: input.parentTaskId ?? null,
          dependsOn: input.dependsOn,
          openspecRef: input.openspecRef ?? null,
          blockedReason: input.blockedReason ?? null,
          acceptanceCriteria: input.acceptanceCriteria,
          sourceThreadId: sourceThreadId ?? null,
          sourceAgentId: callerAgentId,
          paseo: context.paseo as never,
        });
        return {
          text: `Created task ${task.taskId}: "${task.title}" (status=${task.status}, owner=${task.ownerBotId}).`,
          structuredContent: { taskId: task.taskId, task },
        };
      } catch (err) {
        return toErrResult(err);
      }
    },
  });

  const updateTool = defineAgentTool({
    name: "bot_task_update",
    title: "Update Bot Task",
    description:
      "Update a task's status, details, dependencies, parent, owner, bound thread, or deliverables. Pass explicit null to clear nullable fields like blockedReason, openspecRef, parentTaskId, or sourceThreadId.",
    input: z.object({
      taskId: BotTaskIdSchema,
      title: z.string().trim().min(1).max(160).optional(),
      summary: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Plain-language summary written for the user; keep technical details in deliverables.",
        ),
      status: BotTaskStatusSchema.optional(),
      priority: BotTaskPrioritySchema.optional(),
      ownerBotId: BotIdSchema.optional(),
      parentTaskId: BotTaskIdSchema.nullable().optional(),
      sourceThreadId: z.string().trim().min(1).max(128).nullable().optional(),
      dependsOn: z.array(BotTaskIdSchema).max(20).optional(),
      blockedReason: z.string().trim().max(500).nullable().optional(),
      openspecRef: z.string().trim().max(240).nullable().optional(),
      acceptanceCriteria: z
        .array(BotTaskAcceptanceCriterionInputSchema)
        .max(20)
        .optional()
        .describe(
          "User-facing checklist written in plain language; put technical details in deliverables.",
        ),
      progressNote: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .optional()
        .describe(
          "Brief plain-language update for the user; put logs, diffs, or technical details in deliverables.",
        ),
      deliverablesAdd: z.array(BotTaskDeliverableInputSchema).max(10).optional(),
      archiveLingeringAgents: z.boolean().optional().default(false),
    }),
    execute: async (input, context) => {
      try {
        const callerAgentId =
          sourceAgentId ??
          context.agent?.id ??
          (context as { agentId?: string | null }).agentId ??
          null;
        const res = await botTaskService.updateTaskForBotTool({
          callerBot: getLiveBot(),
          taskId: input.taskId,
          title: input.title,
          summary: input.summary,
          status: input.status,
          priority: input.priority,
          ownerBotId: input.ownerBotId,
          parentTaskId: input.parentTaskId,
          sourceThreadId: input.sourceThreadId,
          dependsOn: input.dependsOn,
          blockedReason: input.blockedReason,
          openspecRef: input.openspecRef,
          acceptanceCriteria: input.acceptanceCriteria,
          progressNote: input.progressNote,
          deliverablesAdd: input.deliverablesAdd,
          archiveLingeringAgents: input.archiveLingeringAgents,
          callerAgentId,
          paseo: context.paseo as never,
        });
        const { task, lingeringAgents, prLinkHint } = res;
        let text = `Updated task ${task.taskId}: status=${task.status}, owner=${task.ownerBotId}.`;
        if (lingeringAgents && lingeringAgents.length > 0) {
          const archivedCount = lingeringAgents.filter((a) => a.archived).length;
          const details = lingeringAgents
            .map((a) => {
              let suffix = "active";
              if (a.archived) {
                suffix = "archived";
              } else if (a.protectedReason) {
                suffix = `protected:${a.protectedReason}`;
              } else if (a.error) {
                suffix = `error:${a.error}`;
              }
              return `${a.agentId}(${a.runtimeStatus},${suffix})`;
            })
            .join(", ");
          text += ` Lingering sub-agents (${lingeringAgents.length}, archived=${archivedCount}): ${details}.`;
        }
        if (prLinkHint) {
          text += `\n${prLinkHint}`;
        }
        return {
          text,
          structuredContent: {
            taskId: task.taskId,
            task,
            ...(lingeringAgents && lingeringAgents.length > 0 ? { lingeringAgents } : {}),
            ...(prLinkHint ? { prLinkHint } : {}),
          },
        };
      } catch (err) {
        return toErrResult(err);
      }
    },
  });

  const linkTool = defineAgentTool({
    name: "bot_task_link",
    title: "Link Execution Entity or Deliverable to Task",
    description:
      "Idempotently bind an agent, workspace, delegation, dispatch, handoff, or thread to a task, or attach a deliverable.",
    input: z.object({
      taskId: BotTaskIdSchema,
      kind: BotTaskLinkKindSchema,
      targetId: z.string().trim().min(1).max(200),
      workspaceId: z.string().trim().max(128).nullable().optional(),
      targetBotId: z.string().trim().max(64).nullable().optional(),
      relation: BotTaskLinkRelationSchema.optional().default("executes"),
      label: z.string().trim().max(160).nullable().optional(),
      deliverable: BotTaskDeliverableInputSchema.optional(),
    }),
    execute: async (input, context) => {
      try {
        const res = await botTaskService.linkTaskForBotTool({
          callerBot: getLiveBot(),
          taskId: input.taskId,
          kind: input.kind,
          targetId: input.targetId,
          workspaceId: input.workspaceId ?? null,
          targetBotId: input.targetBotId ?? null,
          relation: input.relation,
          label: input.label ?? null,
          deliverable: input.deliverable,
          paseo: context.paseo as never,
        });
        return {
          text: res.deduplicated
            ? `Task ${res.task.taskId} already linked to ${input.kind}:${input.targetId}.`
            : `Linked ${input.kind}:${input.targetId} to task ${res.task.taskId}.`,
          structuredContent: { ok: true, deduplicated: res.deduplicated, task: res.task },
        };
      } catch (err) {
        return toErrResult(err);
      }
    },
  });

  const tools: AgentToolDefinition[] = [listTool, getTool, createTool, updateTool, linkTool];
  return disabledTools ? tools.filter((t) => !disabledTools.has(t.name)) : tools;
}
