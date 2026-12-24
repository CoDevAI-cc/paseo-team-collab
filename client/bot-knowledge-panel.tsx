import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  normalizeBotKnowledgeTeamSlugs,
  type BotDefinition,
  type BotEvolutionProposal,
  type BotKnowledgeDocSummary,
  type BotKnowledgeMode,
  type BotKnowledgeScope,
  type BotKnowledgeTarget,
  type BotMcpServerEntry,
  type BotSkillSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  BotEvolutionProposalsCard,
  EvolutionProposalItem,
  isEvolutionProposalPromotableToHub,
} from "./bot-evolution-proposals.js";
import { BotHubPromoteModal } from "./bot-hub-promote-modal.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface BotKnowledgePanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  knowledgeDocs: readonly BotKnowledgeDocSummary[];
  writableKnowledgeTargets?: readonly BotKnowledgeTarget[];
  ownerTeams?: readonly string[];
  mcpTemplates: readonly BotMcpServerEntry[];
  evolutionProposals: readonly BotEvolutionProposal[];
  skills?: readonly BotSkillSummary[];
  onRefreshBrain(): Promise<void>;
  onResolveEvolution(proposal: BotEvolutionProposal, decision: "accept" | "reject"): Promise<void>;
  onOpenEvolutionCenter?: () => void;
}

const SCOPE_GROUP_ORDER: readonly BotKnowledgeScope[] = ["host", "team", "member", "bot"];

function normalizeTargetScopeId(
  scope: BotKnowledgeScope,
  scopeId: string | null | undefined,
  botId: string,
): string | null {
  if (scope === "host") return null;
  if (scope === "bot") return scopeId && scopeId.trim() ? scopeId.trim() : botId;
  return scopeId && scopeId.trim() ? scopeId.trim() : null;
}

function makeTargetKey(scope: BotKnowledgeScope, scopeId: string | null | undefined): string {
  return `${scope}:${scopeId ?? ""}`;
}

function pickDefaultTarget(
  targets: readonly BotKnowledgeTarget[],
  botId: string,
): BotKnowledgeTarget {
  const botTarget = targets.find((item) => item.scope === "bot");
  if (botTarget) return botTarget;
  if (targets.length > 0) return targets[0]!;
  return { scope: "bot", scopeId: botId };
}

function sortDocsWithinScope(
  scope: BotKnowledgeScope,
  docs: readonly BotKnowledgeDocSummary[],
): BotKnowledgeDocSummary[] {
  return [...docs].sort((a, b) => {
    if (scope === "team") {
      const scopeCmp = (a.scopeId ?? "").localeCompare(b.scopeId ?? "");
      if (scopeCmp !== 0) return scopeCmp;
    }
    return a.relPath.localeCompare(b.relPath);
  });
}

function extractPolicyViewState(policyInput: BotDefinition["knowledgePolicy"]) {
  const policy = policyInput ?? DEFAULT_BOT_KNOWLEDGE_POLICY;
  return {
    mode: policy.mode,
    includeHostShared: policy.includeHostShared,
    includeTeamKnowledge: policy.includeTeamKnowledge ?? true,
    includeMemberKnowledge: policy.includeMemberKnowledge ?? true,
    teamSlugs: normalizeBotKnowledgeTeamSlugs(policy.teamSlugs ?? []),
  };
}

export function BotKnowledgePanel({
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  knowledgeDocs,
  writableKnowledgeTargets,
  ownerTeams,
  mcpTemplates,
  evolutionProposals,
  skills,
  onRefreshBrain,
  onResolveEvolution,
  onOpenEvolutionCenter,
}: BotKnowledgePanelProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const initialPolicy = bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY;
  const [knowledgeMode, setKnowledgeMode] = useState<BotKnowledgeMode>(initialPolicy.mode);
  const [includeShared, setIncludeShared] = useState<boolean>(initialPolicy.includeHostShared);
  const [includeTeam, setIncludeTeam] = useState<boolean>(
    initialPolicy.includeTeamKnowledge ?? true,
  );
  const [includeMember, setIncludeMember] = useState<boolean>(
    initialPolicy.includeMemberKnowledge ?? true,
  );
  const [teamSlugs, setTeamSlugs] = useState<string[]>(
    normalizeBotKnowledgeTeamSlugs(initialPolicy.teamSlugs ?? []),
  );

  const resolvedWritableTargets = useMemo<BotKnowledgeTarget[]>(() => {
    if (writableKnowledgeTargets !== undefined) {
      return writableKnowledgeTargets.map((target) => ({
        scope: target.scope,
        scopeId: normalizeTargetScopeId(target.scope, target.scopeId, bot.id),
      }));
    }
    // Legacy compatibility: bot-level canEdit only covers bot scope, never host/team/member.
    return canEdit ? [{ scope: "bot", scopeId: bot.id }] : [];
  }, [bot.id, canEdit, writableKnowledgeTargets]);

  const defaultTarget = pickDefaultTarget(resolvedWritableTargets, bot.id);
  const [docScope, setDocScope] = useState<BotKnowledgeScope>(defaultTarget.scope);
  const [docScopeId, setDocScopeId] = useState<string | null>(defaultTarget.scopeId);
  const [docPath, setDocPath] = useState("");
  const [docContent, setDocContent] = useState("");
  const [viewingDoc, setViewingDoc] = useState<{
    scope: BotKnowledgeScope;
    scopeId: string | null;
    relPath: string;
    title: string;
    content: string;
  } | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [promoteProposal, setPromoteProposal] = useState<BotEvolutionProposal | null>(null);
  const [hubPromotableExpanded, setHubPromotableExpanded] = useState(false);
  const [movingDoc, setMovingDoc] = useState<{
    fromScope: BotKnowledgeScope;
    fromScopeId: string | null;
    fromRelPath: string;
    title: string;
    toScope: BotKnowledgeScope;
    toScopeId: string | null;
    toRelPath: string;
    conflictError: string | null;
  } | null>(null);
  const prevBotIdRef = useRef(bot.id);
  const requestSeqRef = useRef(0);
  const activeBotIdRef = useRef(bot.id);
  const latestBotPolicyRef = useRef(bot.knowledgePolicy);

  const applyPolicyViewState = (policyInput: BotDefinition["knowledgePolicy"]) => {
    const next = extractPolicyViewState(policyInput);
    setKnowledgeMode(next.mode);
    setIncludeShared(next.includeHostShared);
    setIncludeTeam(next.includeTeamKnowledge);
    setIncludeMember(next.includeMemberKnowledge);
    setTeamSlugs(next.teamSlugs);
  };

  useEffect(() => {
    latestBotPolicyRef.current = bot.knowledgePolicy;
    const next = extractPolicyViewState(bot.knowledgePolicy);
    setKnowledgeMode(next.mode);
    setIncludeShared(next.includeHostShared);
    setIncludeTeam(next.includeTeamKnowledge);
    setIncludeMember(next.includeMemberKnowledge);
    setTeamSlugs(next.teamSlugs);
  }, [bot.id, bot.knowledgePolicy]);

  useEffect(() => {
    activeBotIdRef.current = bot.id;
    if (prevBotIdRef.current !== bot.id) {
      prevBotIdRef.current = bot.id;
      requestSeqRef.current += 1;
      setBusy(false);
      const nextDefault = pickDefaultTarget(resolvedWritableTargets, bot.id);
      setDocScope(nextDefault.scope);
      setDocScopeId(nextDefault.scopeId);
      setDocPath("");
      setDocContent("");
      setViewingDoc(null);
      setPromoteProposal(null);
      setHubPromotableExpanded(false);
      setMovingDoc(null);
      setResetNonce((n) => n + 1);
    }
  }, [bot.id, resolvedWritableTargets]);

  useEffect(() => {
    if (resolvedWritableTargets.length === 0) return;
    const stillValid = resolvedWritableTargets.some(
      (target) => target.scope === docScope && (target.scopeId ?? null) === (docScopeId ?? null),
    );
    if (!stillValid) {
      const nextDefault = pickDefaultTarget(resolvedWritableTargets, bot.id);
      setDocScope(nextDefault.scope);
      setDocScopeId(nextDefault.scopeId);
    }
  }, [bot.id, docScope, docScopeId, resolvedWritableTargets]);

  const resolvedOwnerTeams = useMemo(() => {
    if (ownerTeams !== undefined) {
      return normalizeBotKnowledgeTeamSlugs(ownerTeams);
    }
    const members = hostEntry.latestSnapshot?.members;
    if (!members || members.length === 0) {
      return undefined;
    }
    const ownerKey = bot.ownerMemberId.trim().toLowerCase();
    const owner = members.find((m) => m.id.trim().toLowerCase() === ownerKey);
    if (!owner || owner.enabled === false) {
      return [];
    }
    return normalizeBotKnowledgeTeamSlugs(owner.teams ?? []);
  }, [bot.ownerMemberId, hostEntry.latestSnapshot?.members, ownerTeams]);

  const writableTargetKeys = useMemo(
    () =>
      new Set(
        resolvedWritableTargets.map((target) =>
          makeTargetKey(target.scope, target.scopeId ?? null),
        ),
      ),
    [resolvedWritableTargets],
  );

  const isDocEditable = (doc: BotKnowledgeDocSummary): boolean => {
    if (typeof doc.canEdit === "boolean") {
      return doc.canEdit;
    }
    if (writableKnowledgeTargets !== undefined) {
      const normalizedScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
      return writableTargetKeys.has(makeTargetKey(doc.scope, normalizedScopeId));
    }
    return doc.scope === "bot" && canEdit;
  };

  const groupedDocs = useMemo(
    () =>
      SCOPE_GROUP_ORDER.map((scope) => ({
        scope,
        docs: sortDocsWithinScope(
          scope,
          knowledgeDocs.filter((doc) => doc.scope === scope),
        ),
      })).filter((group) => group.docs.length > 0),
    [knowledgeDocs],
  );

  const templatesById = new Map(mcpTemplates.map((tpl) => [tpl.id, tpl]));
  const connectedKnowledgeMcpNames: string[] = [];
  for (const binding of bot.mcpBindings) {
    if (!binding.enabled) continue;
    const base = binding.templateId ? templatesById.get(binding.templateId) : binding.inlineServer;
    if (!base || !base.enabled) continue;
    const effRole = binding.roleOverride ?? base.role;
    if (effRole === "knowledge") {
      connectedKnowledgeMcpNames.push(base.name || base.id);
    }
  }

  const pendingKnowledgeProposals = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "knowledge",
  );
  const showPromotableKnowledge =
    canEdit &&
    Boolean(actorMemberId) &&
    Boolean(hostEntry.promoteHubSkill) &&
    bot.hubBinding?.state !== "detached";
  const promotableKnowledgeProposals = showPromotableKnowledge
    ? evolutionProposals.filter(
        (p) => p.target === "knowledge" && isEvolutionProposalPromotableToHub(p),
      )
    : [];

  const persistKnowledgePolicy = async (next: {
    mode: BotKnowledgeMode;
    includeHostShared: boolean;
    includeTeamKnowledge: boolean;
    includeMemberKnowledge: boolean;
    teamSlugs: readonly string[];
  }) => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotBrain) {
      applyPolicyViewState(latestBotPolicyRef.current);
      return;
    }
    const reqSeq = ++requestSeqRef.current;
    const reqBotId = bot.id;
    const isCurrent = () => requestSeqRef.current === reqSeq && activeBotIdRef.current === reqBotId;
    const normalizedSlugs = normalizeBotKnowledgeTeamSlugs(next.teamSlugs);
    const boundedSlugs =
      bot.scope === "personal" && resolvedOwnerTeams !== undefined
        ? normalizedSlugs.filter((slug) => resolvedOwnerTeams.includes(slug))
        : normalizedSlugs;
    setBusy(true);
    let brainSaved = false;
    try {
      await hostEntry.saveBotBrain({
        botId: bot.id,
        actorMemberId,
        knowledgePolicy: {
          ...(bot.knowledgePolicy ?? DEFAULT_BOT_KNOWLEDGE_POLICY),
          mode: next.mode,
          externalMcpIds: bot.knowledgePolicy?.externalMcpIds ?? [],
          includeHostShared: next.includeHostShared,
          includeTeamKnowledge: next.includeTeamKnowledge,
          includeMemberKnowledge: next.includeMemberKnowledge,
          teamSlugs: boundedSlugs,
        },
      });
      brainSaved = true;
      if (!isCurrent()) return;
      toast.show(t("bots.toastBrainSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      if (!isCurrent()) return;
      if (!brainSaved) {
        applyPolicyViewState(latestBotPolicyRef.current);
      }
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (isCurrent()) {
        setBusy(false);
      }
    }
  };

  const formatDocScopeBadge = (doc: {
    scope: BotKnowledgeScope;
    scopeId?: string | null;
  }): string => {
    if (doc.scope === "host") return t("bots.knowledgeScopeHost");
    if (doc.scope === "team")
      return doc.scopeId ? `team:${doc.scopeId}` : t("bots.knowledgeScopeTeam");
    if (doc.scope === "member")
      return doc.scopeId ? `@${doc.scopeId}` : t("bots.knowledgeScopeMember");
    return t("bots.knowledgeScopeBot");
  };

  const formatTargetLabel = (target: BotKnowledgeTarget): string => {
    if (target.scope === "host") return t("bots.knowledgeScopeHost");
    if (target.scope === "team") {
      return t("bots.knowledgeTargetTeam", { slug: target.scopeId ?? "" });
    }
    if (target.scope === "member") {
      return t("bots.knowledgeTargetMember", { id: target.scopeId ?? "" });
    }
    return t("bots.knowledgeScopeBot");
  };

  const formatGroupTitle = (scope: BotKnowledgeScope, count: number): string => {
    if (scope === "host") return t("bots.knowledgeGroupHost", { count });
    if (scope === "team") return t("bots.knowledgeGroupTeam", { count });
    if (scope === "member") return t("bots.knowledgeGroupMember", { count });
    return t("bots.knowledgeGroupBot", { count });
  };

  const handleLoadKnowledgeDoc = async (doc: BotKnowledgeDocSummary) => {
    const editable = isDocEditable(doc);
    const normalizedScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
    const targetWritable = writableTargetKeys.has(makeTargetKey(doc.scope, normalizedScopeId));

    const applyLoadedDoc = (
      loadedScope: BotKnowledgeScope,
      loadedScopeId: string | null,
      loadedPath: string,
      loadedTitle: string,
      loadedContent: string,
    ) => {
      if (editable && targetWritable) {
        setViewingDoc(null);
        setDocScope(loadedScope);
        setDocScopeId(loadedScopeId);
        setDocPath(loadedPath);
        setDocContent(loadedContent);
        setResetNonce((n) => n + 1);
      } else {
        setViewingDoc({
          scope: loadedScope,
          scopeId: loadedScopeId,
          relPath: loadedPath,
          title: loadedTitle,
          content: loadedContent,
        });
      }
    };

    const reqSeq = ++requestSeqRef.current;
    const reqBotId = bot.id;
    const isCurrent = () => requestSeqRef.current === reqSeq && activeBotIdRef.current === reqBotId;

    if (!hostEntry.readBotKnowledge) {
      applyLoadedDoc(doc.scope, normalizedScopeId, doc.relPath, doc.title, doc.snippet ?? "");
      return;
    }

    setBusy(true);
    try {
      const res = await hostEntry.readBotKnowledge({
        botId: bot.id,
        scope: doc.scope,
        ...(doc.scope !== "host" && normalizedScopeId ? { scopeId: normalizedScopeId } : {}),
        relPath: doc.relPath,
        actorMemberId: actorMemberId ?? undefined,
      });
      if (!isCurrent()) return;
      const resScopeId = normalizeTargetScopeId(res.scope, res.scopeId ?? doc.scopeId, bot.id);
      applyLoadedDoc(res.scope, resScopeId, res.relPath, res.title, res.content);
    } catch (error) {
      if (!isCurrent()) return;
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (isCurrent()) {
        setBusy(false);
      }
    }
  };

  const currentTargetWritable = writableTargetKeys.has(makeTargetKey(docScope, docScopeId));

  const handleSaveKnowledgeDoc = async () => {
    if (!currentTargetWritable || !actorMemberId || !hostEntry.saveBotKnowledge) return;
    const trimmedPath = docPath.trim();
    if (!trimmedPath || !docContent.trim()) return;
    const reqSeq = ++requestSeqRef.current;
    const reqBotId = bot.id;
    const isCurrent = () => requestSeqRef.current === reqSeq && activeBotIdRef.current === reqBotId;
    setBusy(true);
    try {
      await hostEntry.saveBotKnowledge({
        botId: bot.id,
        scope: docScope,
        ...(docScope !== "host" && docScopeId ? { scopeId: docScopeId } : {}),
        relPath: trimmedPath,
        content: docContent,
        actorMemberId,
      });
      if (!isCurrent()) return;
      toast.show(t("bots.toastKnowledgeSaved"), { variant: "success" });
      setDocPath("");
      setDocContent("");
      setResetNonce((n) => n + 1);
      await onRefreshBrain();
    } catch (error) {
      if (!isCurrent()) return;
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (isCurrent()) {
        setBusy(false);
      }
    }
  };

  const handleDeleteKnowledgeDoc = async (doc: BotKnowledgeDocSummary) => {
    if (!isDocEditable(doc) || !actorMemberId || !hostEntry.deleteBotKnowledge) return;
    const normalizedScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
    const reqSeq = ++requestSeqRef.current;
    const reqBotId = bot.id;
    const isCurrent = () => requestSeqRef.current === reqSeq && activeBotIdRef.current === reqBotId;
    setBusy(true);
    try {
      await hostEntry.deleteBotKnowledge({
        botId: bot.id,
        scope: doc.scope,
        ...(doc.scope !== "host" && normalizedScopeId ? { scopeId: normalizedScopeId } : {}),
        relPath: doc.relPath,
        actorMemberId,
      });
      if (!isCurrent()) return;
      toast.show(t("bots.toastKnowledgeDeleted"), { variant: "success" });
      if (
        docScope === doc.scope &&
        (docScopeId ?? null) === normalizedScopeId &&
        docPath === doc.relPath
      ) {
        setDocPath("");
        setDocContent("");
      }
      if (
        viewingDoc &&
        viewingDoc.scope === doc.scope &&
        (viewingDoc.scopeId ?? null) === normalizedScopeId &&
        viewingDoc.relPath === doc.relPath
      ) {
        setViewingDoc(null);
      }
      if (
        movingDoc &&
        movingDoc.fromScope === doc.scope &&
        (movingDoc.fromScopeId ?? null) === normalizedScopeId &&
        movingDoc.fromRelPath === doc.relPath
      ) {
        setMovingDoc(null);
      }
      await onRefreshBrain();
    } catch (error) {
      if (!isCurrent()) return;
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (isCurrent()) {
        setBusy(false);
      }
    }
  };

  const getMoveTargetsForDoc = (doc: BotKnowledgeDocSummary): BotKnowledgeTarget[] => {
    if (!isDocEditable(doc) || !actorMemberId || !hostEntry.moveBotKnowledge) {
      return [];
    }
    const currentScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
    const currentKey = makeTargetKey(doc.scope, currentScopeId);
    return resolvedWritableTargets.filter(
      (target) => makeTargetKey(target.scope, target.scopeId) !== currentKey,
    );
  };

  const handleOpenMoveDoc = (doc: BotKnowledgeDocSummary) => {
    const targets = getMoveTargetsForDoc(doc);
    if (targets.length === 0) return;
    const normalizedScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
    if (
      movingDoc &&
      movingDoc.fromScope === doc.scope &&
      (movingDoc.fromScopeId ?? null) === normalizedScopeId &&
      movingDoc.fromRelPath === doc.relPath
    ) {
      setMovingDoc(null);
      return;
    }
    setMovingDoc({
      fromScope: doc.scope,
      fromScopeId: normalizedScopeId,
      fromRelPath: doc.relPath,
      title: doc.title,
      toScope: targets[0]!.scope,
      toScopeId: targets[0]!.scopeId ?? null,
      toRelPath: doc.relPath,
      conflictError: null,
    });
  };

  const handleExecuteMoveDoc = async (overwrite: boolean) => {
    if (!movingDoc || !actorMemberId || !hostEntry.moveBotKnowledge) return;
    const trimmedToPath = movingDoc.toRelPath.trim();
    if (!trimmedToPath) return;
    const reqSeq = ++requestSeqRef.current;
    const reqBotId = bot.id;
    const isCurrent = () => requestSeqRef.current === reqSeq && activeBotIdRef.current === reqBotId;
    setBusy(true);
    try {
      const res = await hostEntry.moveBotKnowledge({
        botId: bot.id,
        fromScope: movingDoc.fromScope,
        ...(movingDoc.fromScope !== "host" && movingDoc.fromScopeId
          ? { fromScopeId: movingDoc.fromScopeId }
          : {}),
        fromRelPath: movingDoc.fromRelPath,
        toScope: movingDoc.toScope,
        ...(movingDoc.toScope !== "host" && movingDoc.toScopeId
          ? { toScopeId: movingDoc.toScopeId }
          : {}),
        toRelPath: trimmedToPath,
        overwrite,
        actorMemberId,
      });
      if (!isCurrent()) return;
      const nextScopeId = normalizeTargetScopeId(res.doc.scope, res.doc.scopeId, bot.id);
      if (
        docScope === movingDoc.fromScope &&
        (docScopeId ?? null) === (movingDoc.fromScopeId ?? null) &&
        docPath === movingDoc.fromRelPath
      ) {
        setDocScope(res.doc.scope);
        setDocScopeId(nextScopeId);
        setDocPath(res.doc.relPath);
      }
      if (
        viewingDoc &&
        viewingDoc.scope === movingDoc.fromScope &&
        (viewingDoc.scopeId ?? null) === (movingDoc.fromScopeId ?? null) &&
        viewingDoc.relPath === movingDoc.fromRelPath
      ) {
        setViewingDoc({
          ...viewingDoc,
          scope: res.doc.scope,
          scopeId: nextScopeId,
          relPath: res.doc.relPath,
          title: res.doc.title,
        });
      }
      setMovingDoc(null);
      toast.show(
        res.overwritten ? t("bots.toastKnowledgeMovedOverwritten") : t("bots.toastKnowledgeMoved"),
        { variant: "success" },
      );
      await onRefreshBrain();
    } catch (error) {
      if (!isCurrent()) return;
      const msg = error instanceof Error ? error.message : String(error);
      if (!overwrite && /409|already exists|conflict/i.test(msg)) {
        setMovingDoc((prev) => (prev ? { ...prev, conflictError: msg } : null));
      } else {
        toast.error(t("bots.toastError", { error: msg }));
      }
    } finally {
      if (isCurrent()) {
        setBusy(false);
      }
    }
  };

  const handleTogglePersonalTeamSlug = (slug: string) => {
    if (!canEdit || busy || bot.scope !== "personal") return;
    const exists = teamSlugs.includes(slug);
    const nextSlugs = exists ? teamSlugs.filter((item) => item !== slug) : [...teamSlugs, slug];
    const bounded =
      resolvedOwnerTeams !== undefined
        ? nextSlugs.filter((item) => resolvedOwnerTeams.includes(item))
        : nextSlugs;
    setTeamSlugs(bounded);
    void persistKnowledgePolicy({
      mode: knowledgeMode,
      includeHostShared: includeShared,
      includeTeamKnowledge: includeTeam,
      includeMemberKnowledge: includeMember,
      teamSlugs: bounded,
    });
  };

  return (
    <View style={styles.section}>
      <BotEvolutionProposalsCard
        theme={theme}
        proposals={pendingKnowledgeProposals}
        canEdit={canEdit}
        busy={busy}
        onResolve={(proposal, decision) => void onResolveEvolution(proposal, decision)}
        onOpenEvolutionCenter={onOpenEvolutionCenter}
      />

      {promotableKnowledgeProposals.length > 0 ? (
        <View
          testID="hub-promotable-knowledge-section"
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Pressable
            testID="hub-promotable-knowledge-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: hubPromotableExpanded }}
            hitSlop={4}
            onPress={() => setHubPromotableExpanded((prev) => !prev)}
            style={styles.collapsibleHeader}
          >
            <Icon
              name={hubPromotableExpanded ? "ChevronDown" : "ChevronRight"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground, flex: 1 }]}>
              {t("bots.hubPromotableSectionTitle", { count: promotableKnowledgeProposals.length })}
            </Text>
          </Pressable>
          {hubPromotableExpanded
            ? promotableKnowledgeProposals.map((proposal) => (
                <EvolutionProposalItem
                  key={proposal.proposalId}
                  theme={theme}
                  proposal={proposal}
                  canEdit={canEdit}
                  busy={busy}
                  onPromoteToHub={(item) => {
                    const full = promotableKnowledgeProposals.find(
                      (p) => p.proposalId === item.proposalId,
                    );
                    if (full) setPromoteProposal(full);
                  }}
                />
              ))
            : null}
        </View>
      ) : null}

      <BotHubPromoteModal
        open={promoteProposal !== null}
        theme={theme}
        hostEntry={hostEntry}
        bot={bot}
        actorMemberId={actorMemberId}
        proposal={promoteProposal}
        skills={skills}
        onClose={() => setPromoteProposal(null)}
      />

      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.knowledgePolicyTitle")}
      </Text>

      <View style={styles.chipRow}>
        {(["local", "hub", "hybrid"] as const).map((mode) => {
          const active = knowledgeMode === mode;
          let label = t("bots.knowledgeModeHybrid");
          if (mode === "local") {
            label = t("bots.knowledgeModeLocal");
          } else if (mode === "hub") {
            label = t("bots.knowledgeModeHub");
          }
          return (
            <Pressable
              key={mode}
              accessibilityRole="button"
              disabled={!canEdit || busy}
              onPress={() => {
                setKnowledgeMode(mode);
                void persistKnowledgePolicy({
                  mode,
                  includeHostShared: includeShared,
                  includeTeamKnowledge: includeTeam,
                  includeMemberKnowledge: includeMember,
                  teamSlugs,
                });
              }}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.switchRow}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
          {t("bots.knowledgeIncludeShared")}
        </Text>
        <Switch
          testID="knowledge-toggle-host"
          value={includeShared}
          disabled={!canEdit || busy}
          onValueChange={(nextVal) => {
            setIncludeShared(nextVal);
            void persistKnowledgePolicy({
              mode: knowledgeMode,
              includeHostShared: nextVal,
              includeTeamKnowledge: includeTeam,
              includeMemberKnowledge: includeMember,
              teamSlugs,
            });
          }}
        />
      </View>

      <View style={styles.switchRow}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
          {t("bots.knowledgeIncludeTeam")}
        </Text>
        <Switch
          testID="knowledge-toggle-team"
          value={includeTeam}
          disabled={!canEdit || busy}
          onValueChange={(nextVal) => {
            setIncludeTeam(nextVal);
            void persistKnowledgePolicy({
              mode: knowledgeMode,
              includeHostShared: includeShared,
              includeTeamKnowledge: nextVal,
              includeMemberKnowledge: includeMember,
              teamSlugs,
            });
          }}
        />
      </View>

      {bot.scope === "personal" ? (
        <View style={styles.switchRow}>
          <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
            {t("bots.knowledgeIncludeMember")}
          </Text>
          <Switch
            testID="knowledge-toggle-member"
            value={includeMember}
            disabled={!canEdit || busy}
            onValueChange={(nextVal) => {
              setIncludeMember(nextVal);
              void persistKnowledgePolicy({
                mode: knowledgeMode,
                includeHostShared: includeShared,
                includeTeamKnowledge: includeTeam,
                includeMemberKnowledge: nextVal,
                teamSlugs,
              });
            }}
          />
        </View>
      ) : null}

      {bot.scope === "personal" ? (
        <View
          testID="knowledge-personal-teams-section"
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {t("bots.knowledgeTeamSlugsTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {t("bots.knowledgeTeamSlugsHint")}
          </Text>
          {(() => {
            if (resolvedOwnerTeams === undefined) {
              return (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.knowledgeTeamSlugsOwnerUnknown")}
                </Text>
              );
            }
            if (resolvedOwnerTeams.length === 0) {
              return (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.knowledgeTeamSlugsEmpty")}
                </Text>
              );
            }
            return (
              <View style={styles.chipRow}>
                {resolvedOwnerTeams.map((slug) => {
                  const active = teamSlugs.includes(slug);
                  return (
                    <Pressable
                      key={slug}
                      testID={`knowledge-team-slug-${slug}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={!canEdit || busy}
                      onPress={() => handleTogglePersonalTeamSlug(slug)}
                      style={[
                        styles.chipBtn,
                        styles.inlineChip,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      {active ? <Icon name="Check" size={11} color={theme.colors.accent} /> : null}
                      <Text
                        style={{
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11,
                        }}
                      >
                        {`team:${slug}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })()}
        </View>
      ) : null}

      <View
        style={[
          styles.noticeBox,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.inlineHeader}>
          <Icon name="Database" size={13} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
            {connectedKnowledgeMcpNames.length > 0
              ? t("bots.knowledgeMcpConnected", { names: connectedKnowledgeMcpNames.join(", ") })
              : t("bots.knowledgeMcpHint")}
          </Text>
        </View>
      </View>

      <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
        {t("bots.knowledgeDocsTitle")}
      </Text>

      {groupedDocs.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.knowledgeDocsEmpty")}
        </Text>
      ) : (
        <View style={styles.groupList}>
          {groupedDocs.map((group) => (
            <View key={group.scope} testID={`knowledge-group-${group.scope}`} style={styles.list}>
              <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                {formatGroupTitle(group.scope, group.docs.length)}
              </Text>
              {group.docs.map((doc) => {
                const editable = isDocEditable(doc);
                const normalizedScopeId = normalizeTargetScopeId(doc.scope, doc.scopeId, bot.id);
                const docKey = `${doc.scope}:${doc.scopeId ?? ""}:${doc.relPath}`;
                const moveTargets = getMoveTargetsForDoc(doc);
                const isMovingThisDoc = Boolean(
                  movingDoc &&
                  movingDoc.fromScope === doc.scope &&
                  (movingDoc.fromScopeId ?? null) === normalizedScopeId &&
                  movingDoc.fromRelPath === doc.relPath &&
                  moveTargets.length > 0,
                );
                return (
                  <View key={docKey} style={styles.docItem}>
                    <View
                      style={[
                        styles.docRow,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void handleLoadKnowledgeDoc(doc)}
                        style={styles.docMainBtn}
                      >
                        <View style={styles.inlineHeader}>
                          <Icon name="FileText" size={12} color={theme.colors.foregroundMuted} />
                          <Text
                            numberOfLines={1}
                            style={{
                              color: theme.colors.foreground,
                              fontSize: 12,
                              fontWeight: "600",
                              flex: 1,
                            }}
                          >
                            {doc.title}
                          </Text>
                          <Text
                            style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}
                          >
                            {formatDocScopeBadge(doc)}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                        >
                          {doc.relPath}
                          {doc.whenToUse ? ` · ${doc.whenToUse}` : ""}
                        </Text>
                      </Pressable>
                      {moveTargets.length > 0 ? (
                        <Pressable
                          testID={`knowledge-move-${docKey}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("bots.knowledgeMoveAction")}
                          disabled={busy}
                          onPress={() => handleOpenMoveDoc(doc)}
                          style={styles.iconBtn}
                        >
                          <Icon
                            name="ArrowRightLeft"
                            size={13}
                            color={
                              isMovingThisDoc ? theme.colors.accent : theme.colors.foregroundMuted
                            }
                          />
                        </Pressable>
                      ) : null}
                      {editable ? (
                        <Pressable
                          testID={`knowledge-delete-${docKey}`}
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => void handleDeleteKnowledgeDoc(doc)}
                          style={styles.iconBtn}
                        >
                          <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                        </Pressable>
                      ) : null}
                    </View>
                    {isMovingThisDoc && movingDoc ? (
                      <View
                        testID="knowledge-move-panel"
                        style={[
                          styles.card,
                          {
                            borderColor: theme.colors.accent,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      >
                        <View style={styles.inlineHeader}>
                          <Text
                            numberOfLines={1}
                            style={{
                              color: theme.colors.foreground,
                              fontSize: 12,
                              fontWeight: "600",
                              flex: 1,
                            }}
                          >
                            {t("bots.knowledgeMoveTitle", { title: movingDoc.title })}
                          </Text>
                          <Pressable
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => setMovingDoc(null)}
                            style={styles.iconBtn}
                          >
                            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                          </Pressable>
                        </View>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {t("bots.knowledgeMoveTargetLabel")}
                        </Text>
                        <View style={styles.chipRow}>
                          {moveTargets.map((target) => {
                            const targetKey = makeTargetKey(target.scope, target.scopeId);
                            const active =
                              targetKey === makeTargetKey(movingDoc.toScope, movingDoc.toScopeId);
                            return (
                              <Pressable
                                key={targetKey}
                                testID={`knowledge-move-target-${targetKey}`}
                                accessibilityRole="button"
                                accessibilityState={{ selected: active }}
                                disabled={busy}
                                onPress={() =>
                                  setMovingDoc((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          toScope: target.scope,
                                          toScopeId: target.scopeId ?? null,
                                          conflictError: null,
                                        }
                                      : null,
                                  )
                                }
                                style={[
                                  styles.chipBtn,
                                  {
                                    backgroundColor: active
                                      ? theme.colors.surface2
                                      : theme.colors.surface1,
                                    borderColor: active ? theme.colors.accent : theme.colors.border,
                                  },
                                ]}
                              >
                                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                                  {formatTargetLabel(target)}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                          {t("bots.knowledgeMovePathLabel")}
                        </Text>
                        <TextInput
                          testID="knowledge-move-path-input"
                          value={movingDoc.toRelPath}
                          onChangeText={(nextPath) =>
                            setMovingDoc((prev) =>
                              prev ? { ...prev, toRelPath: nextPath, conflictError: null } : null,
                            )
                          }
                          placeholder={t("bots.knowledgePathPlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                        {movingDoc.conflictError ? (
                          <View
                            testID="knowledge-move-conflict-notice"
                            style={[
                              styles.noticeBox,
                              {
                                borderColor: theme.colors.statusWarning,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          >
                            <View style={styles.inlineHeader}>
                              <Icon
                                name="AlertTriangle"
                                size={13}
                                color={theme.colors.statusWarning}
                              />
                              <Text
                                style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}
                              >
                                {t("bots.knowledgeMoveConflictPrompt")}
                              </Text>
                            </View>
                          </View>
                        ) : null}
                        <View style={styles.moveActionRow}>
                          <Pressable
                            testID="knowledge-move-cancel"
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => setMovingDoc(null)}
                            style={[
                              styles.chipBtn,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                              {t("bots.knowledgeMoveCancel")}
                            </Text>
                          </Pressable>
                          {movingDoc.conflictError ? (
                            <Pressable
                              testID="knowledge-move-confirm-overwrite"
                              accessibilityRole="button"
                              disabled={busy || !movingDoc.toRelPath.trim()}
                              onPress={() => void handleExecuteMoveDoc(true)}
                              style={[
                                styles.primaryBtn,
                                styles.moveConfirmBtn,
                                {
                                  backgroundColor: theme.colors.statusWarning,
                                  opacity: busy || !movingDoc.toRelPath.trim() ? 0.5 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                                {t("bots.knowledgeMoveOverwriteConfirm")}
                              </Text>
                            </Pressable>
                          ) : (
                            <Pressable
                              testID="knowledge-move-confirm"
                              accessibilityRole="button"
                              disabled={busy || !movingDoc.toRelPath.trim()}
                              onPress={() => void handleExecuteMoveDoc(false)}
                              style={[
                                styles.primaryBtn,
                                styles.moveConfirmBtn,
                                {
                                  backgroundColor: theme.colors.accent,
                                  opacity: busy || !movingDoc.toRelPath.trim() ? 0.5 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                                {t("bots.knowledgeMoveConfirm")}
                              </Text>
                            </Pressable>
                          )}
                        </View>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      )}

      {viewingDoc ? (
        <View
          testID="knowledge-readonly-preview"
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.inlineHeader}>
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}
            >
              {viewingDoc.title}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.knowledgeReadOnlyBadge")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setViewingDoc(null)}
              style={styles.iconBtn}
            >
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {`${formatDocScopeBadge(viewingDoc)} · ${viewingDoc.relPath}`}
          </Text>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: 12 }}>
            {viewingDoc.content}
          </Text>
        </View>
      ) : null}

      {resolvedWritableTargets.length > 0 ? (
        <View
          testID="knowledge-write-form"
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {t("bots.knowledgeFormAddTitle")}
          </Text>
          <View style={styles.chipRow}>
            {resolvedWritableTargets.map((target) => {
              const targetKey = makeTargetKey(target.scope, target.scopeId);
              const active = targetKey === makeTargetKey(docScope, docScopeId);
              return (
                <Pressable
                  key={targetKey}
                  testID={`knowledge-target-${targetKey}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    setDocScope(target.scope);
                    setDocScopeId(target.scopeId ?? null);
                  }}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {formatTargetLabel(target)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput
            value={docPath}
            onChangeText={setDocPath}
            placeholder={t("bots.knowledgePathPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <AgentTextAssist
            theme={theme}
            fieldKind="bot_knowledge"
            value={docContent}
            onApply={setDocContent}
            onOptimize={hostEntry.optimizeText}
            botId={bot.id}
            actorMemberId={actorMemberId}
            resetKey={resetNonce}
            contextHints={docPath.trim() ? { relPath: docPath.trim() } : undefined}
            disabled={!currentTargetWritable}
          />
          <TextInput
            value={docContent}
            onChangeText={setDocContent}
            multiline
            placeholder={t("bots.knowledgeContentPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.codeAreaSmall,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || !currentTargetWritable || !docPath.trim() || !docContent.trim()}
            onPress={() => void handleSaveKnowledgeDoc()}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  busy || !currentTargetWritable || !docPath.trim() || !docContent.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
              {t("bots.knowledgeSaveAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  sectionTitle: { fontSize: 13, fontWeight: "600" },
  sectionSubTitle: { fontSize: 12, fontWeight: "600" },
  groupList: { gap: 10 },
  groupTitle: { fontSize: 11, fontWeight: "600" },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chipBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  inlineChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  noticeBox: { borderWidth: 1, borderRadius: 8, padding: 8 },
  inlineHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  collapsibleHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  list: { gap: 8 },
  docItem: { gap: 6 },
  docRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  docMainBtn: { flex: 1, gap: 2 },
  moveActionRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 8,
  },
  moveConfirmBtn: {
    paddingVertical: 6,
  },
  iconBtn: { padding: 4 },
  card: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 6 },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  codeAreaSmall: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    minHeight: 110,
    fontSize: 12,
    textAlignVertical: "top",
  },
  primaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
  },
  primaryBtnText: { fontSize: 12, fontWeight: "600" },
});
