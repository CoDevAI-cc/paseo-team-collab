import crypto from "node:crypto";
import {
  resolveEvolutionProposalRelPath,
  type BotDefinition,
  type BotEvolutionConflictState,
  type BotEvolutionProposal,
} from "../shared/contracts.js";
import { parseKnowledgeEvolutionTargetPath } from "./bot-knowledge-access.js";
import type { BotStore } from "./bot-store.js";

export interface EvolutionTargetDiskState {
  existed: boolean;
  content: string;
  sha256: string;
  relPath: string;
}

export function computeEvolutionContentSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function computeEvolutionConflictState(
  proposal: Pick<BotEvolutionProposal, "baseExisted" | "baseContentSha256">,
  disk: Pick<EvolutionTargetDiskState, "existed" | "sha256">,
): BotEvolutionConflictState {
  if (
    proposal.baseExisted === null ||
    proposal.baseExisted === undefined ||
    proposal.baseContentSha256 === null ||
    proposal.baseContentSha256 === undefined
  ) {
    return "unverified";
  }
  if (Boolean(proposal.baseExisted) !== disk.existed) {
    return "conflicted";
  }
  if (disk.existed && proposal.baseContentSha256 !== disk.sha256) {
    return "conflicted";
  }
  return "clean";
}

export function readEvolutionTargetDiskState(
  botStore: BotStore,
  bot: Pick<BotDefinition, "id" | "scope" | "ownerMemberId">,
  proposal: Pick<BotEvolutionProposal, "target" | "skillId" | "targetPath">,
): EvolutionTargetDiskState {
  const relPath = resolveEvolutionProposalRelPath(proposal);
  switch (proposal.target) {
    case "soul": {
      const meta = botStore.readSoulWithMeta(bot.id);
      return {
        existed: meta.exists,
        content: meta.content,
        sha256: meta.exists ? computeEvolutionContentSha256(meta.content) : "",
        relPath,
      };
    }
    case "agents": {
      const meta = botStore.readAgents(bot.id);
      return {
        existed: meta.exists,
        content: meta.content,
        sha256: meta.exists ? computeEvolutionContentSha256(meta.content) : "",
        relPath,
      };
    }
    case "user_override": {
      const meta = botStore.readUserOverrideWithMeta(bot.id);
      return {
        existed: meta.exists,
        content: meta.content,
        sha256: meta.exists ? computeEvolutionContentSha256(meta.content) : "",
        relPath,
      };
    }
    case "knowledge": {
      const targetPath = proposal.targetPath?.trim();
      if (!targetPath) {
        return { existed: false, content: "", sha256: "", relPath };
      }
      const parsed = parseKnowledgeEvolutionTargetPath(targetPath);
      if (parsed.scope === "member") {
        const doc = botStore.readKnowledgeDoc("member", parsed.relPath, parsed.memberId);
        const memberRelPath = `knowledge/members/${parsed.memberId}/${parsed.relPath.slice("knowledge/".length)}`;
        return doc !== null
          ? {
              existed: true,
              content: doc.content,
              sha256: computeEvolutionContentSha256(doc.content),
              relPath: memberRelPath,
            }
          : { existed: false, content: "", sha256: "", relPath: memberRelPath };
      }
      const doc = botStore.readKnowledgeDoc("bot", parsed.relPath, bot.id);
      return doc !== null
        ? {
            existed: true,
            content: doc.content,
            sha256: computeEvolutionContentSha256(doc.content),
            relPath: parsed.relPath,
          }
        : { existed: false, content: "", sha256: "", relPath: parsed.relPath };
    }
    case "private_skill": {
      if (!proposal.skillId) {
        return { existed: false, content: "", sha256: "", relPath };
      }
      if (proposal.targetPath && proposal.targetPath !== "SKILL.md") {
        const content = botStore.readPrivateSkillReference(
          bot.id,
          proposal.skillId,
          proposal.targetPath,
        );
        return content !== null
          ? {
              existed: true,
              content,
              sha256: computeEvolutionContentSha256(content),
              relPath,
            }
          : { existed: false, content: "", sha256: "", relPath };
      }
      const content = botStore.readPrivateSkill(bot.id, proposal.skillId);
      return content !== null
        ? {
            existed: true,
            content,
            sha256: computeEvolutionContentSha256(content),
            relPath,
          }
        : { existed: false, content: "", sha256: "", relPath };
    }
    default: {
      const _exhaustive: never = proposal.target;
      throw new Error(`Unsupported evolution target '${String(_exhaustive)}'`);
    }
  }
}

export function deleteEvolutionTargetFromDisk(
  botStore: BotStore,
  bot: Pick<BotDefinition, "id">,
  proposal: Pick<BotEvolutionProposal, "target" | "skillId" | "targetPath">,
): boolean {
  switch (proposal.target) {
    case "soul":
      return botStore.deleteSoul(bot.id);
    case "agents":
      return botStore.deleteAgents(bot.id);
    case "user_override":
      return botStore.deleteUserOverride(bot.id);
    case "knowledge": {
      const parsed = parseKnowledgeEvolutionTargetPath(proposal.targetPath);
      if (parsed.scope === "member") {
        return botStore.deleteKnowledgeDoc("member", parsed.relPath, parsed.memberId);
      }
      return botStore.deleteKnowledgeDoc("bot", parsed.relPath, bot.id);
    }
    case "private_skill": {
      if (!proposal.skillId) {
        throw new Error("Evolution proposal is missing skillId");
      }
      if (proposal.targetPath && proposal.targetPath !== "SKILL.md") {
        return botStore.deletePrivateSkillReference(bot.id, proposal.skillId, proposal.targetPath);
      }
      return botStore.deletePrivateSkillMainFile(bot.id, proposal.skillId);
    }
    default: {
      const _exhaustive: never = proposal.target;
      throw new Error(`Unsupported evolution target '${String(_exhaustive)}'`);
    }
  }
}
