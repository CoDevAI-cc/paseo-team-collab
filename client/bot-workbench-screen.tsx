import React, {
  type ComponentType,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type LayoutChangeEvent, Pressable, StyleSheet, Text, View } from "react-native";
import { useHosts, type PluginScreenProps } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_CANONICAL_INSPECTOR_TABS,
  makeBotDockKey,
  normalizeBotInspectorTab,
  pickUrgentBotThreadId,
  type BotAttachmentRole,
  type BotCanonicalInspectorTab,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotThreadSummary,
  type BotWritePolicy,
  type TeamCollabBotsBrainReadOutput,
} from "../shared/contracts.js";
import { detectBotThreadModeDrift, splitBotProviderSpec } from "../shared/bots.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import {
  buildBotModelSubmitPayload,
  detectBotThreadModelDrift,
  formatBotModelSummary,
  resolveNextThinkingOptionId,
} from "../shared/bot-model-picker.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotEditorModal } from "./bot-editor-modal.js";
import { BotInspectorPanels } from "./bot-inspector-panels.js";
import {
  getActiveTeamCollabBot,
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  setActiveTeamCollabBot,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
  type HostProviderOption,
} from "./host-registry.js";
import { ThreadPickerModal } from "./thread-picker.js";
import {
  getSidebarPreferences,
  makeBotWorkbenchThreadDraftKey,
  updateBotWorkbenchDraft,
  updateBotWorkbenchInspectorTab,
  updateBotWorkbenchLastThread,
  updateBotWorkbenchSplitWidth,
  updateSidebarPreferences,
  useDefaultMemberId,
  useSidebarPreferences,
} from "./web.js";
import { useTeamCollabTranslation } from "./messages.js";

type WorkbenchMobileTab = "chat" | BotCanonicalInspectorTab;

export const MAX_TOPBAR_BOT_ACTIONS = 4;

function resolveThreadStatusColor(
  status: BotRuntimeStatus | undefined,
  unread: boolean | undefined,
  theme: PluginScreenProps["theme"],
): string | null {
  if (status === "waiting_permission" || status === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (status === "error") {
    return theme.colors.statusDanger;
  }
  if (status === "running") {
    return theme.colors.accent;
  }
  if (status === "unread" || unread === true) {
    return theme.colors.statusDanger;
  }
  return null;
}

export function BotWorkbenchScreen({ theme, host, layout, params, navigation }: PluginScreenProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs] = useSidebarPreferences();
  const inspectorOpen = sidebarPrefs.botWorkbenchInspectorOpen;
  const setInspectorOpenPersisted = useCallback((nextOpen: boolean) => {
    updateSidebarPreferences({ botWorkbenchInspectorOpen: nextOpen });
  }, []);
  const paramActorMemberId =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

  const targetHostId = params.hostId || host.id;
  const botId = params.botId || "";
  const workbenchBotKey = makeBotDockKey(targetHostId, botId);
  const requestedThreadId = params.threadId || "";
  const requestedInspectorTab = normalizeBotInspectorTab(params.inspectorTab);
  const persistedLastThreadId = sidebarPrefs.botWorkbenchUi.lastThreadByBot[workbenchBotKey] ?? "";
  const persistedInspectorTab =
    sidebarPrefs.botWorkbenchUi.inspectorTabByBot[workbenchBotKey] ?? "setup";

  const hostDisplayName = useMemo(() => {
    const matched = paseoHosts.find((entry) => entry.serverId === targetHostId);
    if (matched?.label?.trim()) {
      return matched.label.trim();
    }
    if (host.id === targetHostId && host.label?.trim()) {
      return host.label.trim();
    }
    return targetHostId;
  }, [host.id, host.label, paseoHosts, targetHostId]);

  const hostEntry = useMemo(
    () =>
      getTeamCollabHostEntry(targetHostId) ??
      hosts.find((h) => h.hostId === targetHostId) ??
      hosts.find((h) => typeof h.readBotBrain === "function") ??
      null,
    [hosts, targetHostId],
  );

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<"permission_denied" | "not_found" | null>(null);
  const [summary, setSummary] = useState<BotRuntimeSummary | null>(null);
  const [brain, setBrain] = useState<TeamCollabBotsBrainReadOutput | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string>(
    () => requestedThreadId || persistedLastThreadId,
  );
  const [mobileTab, setMobileTab] = useState<WorkbenchMobileTab>("chat");
  const [inspectorTab, setInspectorTab] = useState<BotCanonicalInspectorTab>(
    () => requestedInspectorTab ?? persistedInspectorTab,
  );
  const [desktopSplitWidth, setDesktopSplitWidth] = useState(
    () => sidebarPrefs.botWorkbenchUi.splitWidth,
  );
  const [editorOpen, setEditorOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const [attachModalOpen, setAttachModalOpen] = useState(false);
  const [attachSearch, setAttachSearch] = useState("");
  const [attachableBots, setAttachableBots] = useState<BotRuntimeSummary[]>([]);
  const [loadingAttachableBots, setLoadingAttachableBots] = useState(false);
  const [pendingAttachedBots, setPendingAttachedBots] = useState<
    Array<{ botId: string; handle: string; name: string; role: BotAttachmentRole }>
  >([]);

  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [renamingThread, setRenamingThread] = useState<BotThreadSummary | null>(null);
  const [renameTitleDraft, setRenameTitleDraft] = useState("");
  const [threadActionsOpen, setThreadActionsOpen] = useState(false);
  useEffect(() => {
    setThreadActionsOpen(false);
    setThreadPickerOpen(false);
    setRenamingThread(null);
    setAttachModalOpen(false);
    setAttachSearch("");
    setPendingAttachedBots([]);
  }, [botId, targetHostId]);
  const [archivedModalOpen, setArchivedModalOpen] = useState(false);
  const [viewingArchivedThreadId, setViewingArchivedThreadId] = useState<string | null>(null);
  const [threadBusy, setThreadBusy] = useState(false);
  const [draftMessage, setDraftMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [hostProviders, setHostProviders] = useState<HostProviderOption[]>([]);

  const hostEntryRef = useRef(hostEntry);
  hostEntryRef.current = hostEntry;
  const resolvedHostId = hostEntry?.hostId ?? "";
  const hasBotRpc = Boolean(hostEntry?.getBot && hostEntry?.readBotBrain);
  const targetKey = `${resolvedHostId}:${botId}:${effectiveActorMemberId ?? ""}`;
  const loadedTargetKeyRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const providerSeqRef = useRef(0);
  const selfNotifyRef = useRef(false);
  const mountedRef = useRef(true);
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;
  const markedReadKeyRef = useRef("");
  const appliedReqThreadRef = useRef("");
  const appliedReqInspectorRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    appliedReqThreadRef.current = "";
  }, [targetKey, requestedThreadId]);

  useEffect(() => {
    appliedReqInspectorRef.current = "";
  }, [targetKey, requestedInspectorTab]);

  const selectInspectorTab = useCallback(
    (tabId: BotCanonicalInspectorTab) => {
      setInspectorTab(tabId);
      updateBotWorkbenchInspectorTab(workbenchBotKey, tabId);
    },
    [workbenchBotKey],
  );

  useEffect(() => {
    if (requestedInspectorTab) return;
    setInspectorTab(
      getSidebarPreferences().botWorkbenchUi.inspectorTabByBot[workbenchBotKey] ?? "setup",
    );
  }, [requestedInspectorTab, workbenchBotKey]);

  useEffect(() => {
    if (!requestedInspectorTab) return;
    const reqKey = `${targetKey}:${requestedInspectorTab}`;
    if (appliedReqInspectorRef.current === reqKey) return;
    appliedReqInspectorRef.current = reqKey;
    selectInspectorTab(requestedInspectorTab);
    setInspectorOpenPersisted(true);
    setMobileTab(requestedInspectorTab);
  }, [requestedInspectorTab, selectInspectorTab, setInspectorOpenPersisted, targetKey]);

  const handleDesktopSplitLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setDesktopSplitWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      updateBotWorkbenchSplitWidth(nextWidth);
    }
  }, []);

  const emitTeamBotsChanged = useCallback(() => {
    selfNotifyRef.current = true;
    try {
      notifyTeamBotsChanged();
    } finally {
      selfNotifyRef.current = false;
    }
  }, []);

  useEffect(
    () =>
      subscribeTeamBotsChanged(() => {
        if (selfNotifyRef.current) return;
        setRefreshSeq((n) => n + 1);
      }),
    [],
  );

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const currentHostEntry = hostEntryRef.current;
    if (
      !resolvedHostId ||
      !hasBotRpc ||
      !currentHostEntry ||
      !botId ||
      !currentHostEntry.getBot ||
      !currentHostEntry.readBotBrain
    ) {
      if (seq !== loadSeqRef.current) return;
      loadedTargetKeyRef.current = null;
      setSummary(null);
      setBrain(null);
      setLoadError("not_found");
      setLoading(false);
      return;
    }
    setLoadError(null);
    try {
      const botRes = await currentHostEntry.getBot({
        botId,
        actorMemberId: effectiveActorMemberId ?? undefined,
      });
      if (seq !== loadSeqRef.current) return;
      if (!botRes.found || !botRes.summary) {
        loadedTargetKeyRef.current = null;
        setSummary(null);
        setBrain(null);
        setLoadError("not_found");
        return;
      }
      const brainRes = await currentHostEntry.readBotBrain({
        botId,
        actorMemberId: effectiveActorMemberId ?? undefined,
      });
      if (seq !== loadSeqRef.current) return;
      loadedTargetKeyRef.current = targetKey;
      setSummary(botRes.summary);
      setBrain(brainRes);
      setSelectedThreadId((prev) => {
        if (prev && brainRes.threads.some((thr) => thr.threadId === prev)) {
          return prev;
        }
        if (
          requestedThreadId &&
          brainRes.threads.some((thr) => thr.threadId === requestedThreadId)
        ) {
          return requestedThreadId;
        }
        const savedThreadId =
          getSidebarPreferences().botWorkbenchUi.lastThreadByBot[workbenchBotKey];
        if (savedThreadId && brainRes.threads.some((thr) => thr.threadId === savedThreadId)) {
          return savedThreadId;
        }
        return pickUrgentBotThreadId(brainRes.threads) ?? brainRes.threads[0]?.threadId ?? "";
      });
      setViewingArchivedThreadId((prev) => {
        if (prev && (brainRes.archivedThreads ?? []).some((thr) => thr.threadId === prev)) {
          return prev;
        }
        return null;
      });
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      loadedTargetKeyRef.current = null;
      const msg = error instanceof Error ? error.message : String(error);
      setSummary(null);
      setBrain(null);
      setLoadError(/permission denied/i.test(msg) ? "permission_denied" : "not_found");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [resolvedHostId, hasBotRpc, botId, effectiveActorMemberId, requestedThreadId, targetKey]);

  const refreshBrainAndNotifyDock = useCallback(async () => {
    await loadData();
    emitTeamBotsChanged();
  }, [loadData, emitTeamBotsChanged]);

  useEffect(() => {
    if (loadedTargetKeyRef.current !== targetKey) {
      setLoading(true);
    }
    void loadData();
  }, [loadData, refreshSeq, targetKey]);

  useEffect(() => {
    const seq = ++providerSeqRef.current;
    const listProviders = hostEntry?.listProviders;
    if (!resolvedHostId || typeof listProviders !== "function") {
      setHostProviders([]);
      return;
    }
    void listProviders()
      .then((list) => {
        if (mountedRef.current && seq === providerSeqRef.current) {
          setHostProviders(list ?? []);
        }
      })
      .catch(() => {
        if (mountedRef.current && seq === providerSeqRef.current) {
          setHostProviders([]);
        }
      });
  }, [resolvedHostId, hostEntry, refreshSeq]);

  const threads = useMemo(() => {
    const baseThreads = brain?.threads ?? [];
    const liveById = new Map((summary?.threads ?? []).map((thr) => [thr.threadId, thr]));
    return baseThreads.map((thr) => {
      const live = liveById.get(thr.threadId);
      return live ? { ...thr, ...live } : thr;
    });
  }, [brain?.threads, summary?.threads]);

  useEffect(() => {
    if (!requestedThreadId || appliedReqThreadRef.current === requestedThreadId) {
      return;
    }
    const available = threads.length > 0 ? threads : (summary?.threads ?? []);
    if (available.some((thr) => thr.threadId === requestedThreadId)) {
      appliedReqThreadRef.current = requestedThreadId;
      setViewingArchivedThreadId(null);
      setSelectedThreadId(requestedThreadId);
    }
  }, [requestedThreadId, threads, summary?.threads]);

  const activeThread = useMemo(() => {
    const candidateThreads = threads.length > 0 ? threads : (summary?.threads ?? []);
    if (candidateThreads.length === 0) return null;
    return candidateThreads.find((thr) => thr.threadId === selectedThreadId) ?? candidateThreads[0];
  }, [threads, summary?.threads, selectedThreadId]);

  const activeThreadId = activeThread?.threadId ?? null;
  useEffect(() => {
    if (
      loadedTargetKeyRef.current !== targetKey ||
      loading ||
      loadError ||
      !targetHostId ||
      !botId
    ) {
      return;
    }
    setActiveTeamCollabBot({
      hostId: targetHostId,
      botId,
      threadId: activeThreadId,
    });
    if (activeThreadId) {
      updateBotWorkbenchLastThread(workbenchBotKey, activeThreadId);
    }
  }, [activeThreadId, botId, loadError, loading, targetHostId, targetKey, workbenchBotKey]);

  const activeDraftKey = activeThreadId
    ? makeBotWorkbenchThreadDraftKey(targetHostId, botId, activeThreadId)
    : "";

  useEffect(() => {
    if (!activeDraftKey) {
      setDraftMessage("");
      return;
    }
    setDraftMessage(getSidebarPreferences().botWorkbenchUi.draftByThread[activeDraftKey] ?? "");
  }, [activeDraftKey]);

  const handleDraftChange = useCallback(
    (nextText: string) => {
      setDraftMessage(nextText);
      if (activeDraftKey) {
        updateBotWorkbenchDraft(activeDraftKey, nextText);
      }
    },
    [activeDraftKey],
  );

  useEffect(() => {
    return () => {
      const current = getActiveTeamCollabBot();
      if (current && current.hostId === targetHostId && current.botId === botId) {
        setActiveTeamCollabBot(null);
      }
    };
  }, [botId, targetHostId]);

  const archivedThreads = brain?.archivedThreads ?? [];
  const viewingArchivedThread: BotThreadSummary | null = useMemo(() => {
    if (!viewingArchivedThreadId) return null;
    return archivedThreads.find((thr) => thr.threadId === viewingArchivedThreadId) ?? null;
  }, [archivedThreads, viewingArchivedThreadId]);
  const displayedThread = viewingArchivedThread ?? activeThread;

  const activeThreadIsUnread = Boolean(
    activeThread &&
    (activeThread.unread ||
      activeThread.liveStatus === "needs_input" ||
      activeThread.liveStatus === "unread"),
  );
  const activeThreadMarkKey = activeThread
    ? `${targetKey}:${activeThread.threadId}:${activeThread.lastTurnCompletedAt ?? ""}:${activeThread.liveStatus ?? ""}:${activeThread.unread ? "1" : "0"}`
    : "";

  useEffect(() => {
    if (
      loadedTargetKeyRef.current !== targetKey ||
      viewingArchivedThread ||
      !activeThread ||
      !activeThreadIsUnread ||
      !activeThreadMarkKey
    ) {
      return;
    }
    const markBotRead = hostEntryRef.current?.markBotRead;
    if (typeof markBotRead !== "function") {
      return;
    }
    if (markedReadKeyRef.current === activeThreadMarkKey) {
      return;
    }
    markedReadKeyRef.current = activeThreadMarkKey;
    const capturedTargetKey = targetKey;
    void markBotRead({
      botId,
      threadId: activeThread.threadId,
      actorMemberId: effectiveActorMemberId ?? undefined,
    })
      .then((res) => {
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== capturedTargetKey ||
          loadedTargetKeyRef.current !== capturedTargetKey
        ) {
          return;
        }
        if (res?.ok && res.summary) {
          setSummary(res.summary);
          emitTeamBotsChanged();
        }
      })
      .catch(() => {
        if (markedReadKeyRef.current === activeThreadMarkKey) {
          markedReadKeyRef.current = "";
        }
      });
  }, [
    viewingArchivedThread,
    activeThread,
    activeThreadIsUnread,
    activeThreadMarkKey,
    botId,
    effectiveActorMemberId,
    emitTeamBotsChanged,
    targetKey,
  ]);

  useEffect(() => {
    if (!resolvedHostId || !hasBotRpc || !botId) {
      return;
    }
    const capturedTargetKey = targetKey;
    const timer = setInterval(() => {
      const currentGetBot = hostEntryRef.current?.getBot;
      if (!currentGetBot) {
        return;
      }
      void currentGetBot({
        botId,
        actorMemberId: effectiveActorMemberId ?? undefined,
      })
        .then((res) => {
          const nextSummary = res?.found ? res.summary : null;
          if (
            !mountedRef.current ||
            activeTargetKeyRef.current !== capturedTargetKey ||
            !nextSummary
          ) {
            return;
          }
          setSummary((prev) => (prev && deepJsonEqual(prev, nextSummary) ? prev : nextSummary));
        })
        .catch(() => {
          // Ignore background status poll errors
        });
    }, 6_000);
    return () => clearInterval(timer);
  }, [resolvedHostId, hasBotRpc, botId, effectiveActorMemberId, targetKey]);

  const candidateAgentChat = Reflect.get(PaseoUi, "AgentChat");
  const OptionalAgentChat =
    typeof candidateAgentChat === "function"
      ? (candidateAgentChat as ComponentType<{ agentId: string; composer?: unknown }>)
      : null;

  const loadAttachableBots = useCallback(async () => {
    const listBots = hostEntryRef.current?.listBots;
    if (!hostEntryRef.current || typeof listBots !== "function") {
      setAttachableBots([]);
      return;
    }
    setLoadingAttachableBots(true);
    try {
      const res = await listBots({ actorMemberId: effectiveActorMemberId ?? undefined });
      if (mountedRef.current) {
        setAttachableBots((res.bots ?? []).filter((item) => item.bot.id !== botId));
      }
    } catch {
      // Ignore transient host list failure
    } finally {
      if (mountedRef.current) {
        setLoadingAttachableBots(false);
      }
    }
  }, [botId, effectiveActorMemberId]);

  useEffect(() => {
    if (!attachModalOpen) return;
    void loadAttachableBots();
  }, [attachModalOpen, loadAttachableBots]);

  const filteredAttachableBots = useMemo(() => {
    const q = attachSearch.trim().toLowerCase();
    if (!q) return attachableBots;
    return attachableBots.filter((item) => {
      const handle = (item.bot.shortName || "").toLowerCase();
      return (
        item.bot.name.toLowerCase().includes(q) ||
        item.bot.id.toLowerCase().includes(q) ||
        handle.includes(q) ||
        (item.bot.description ?? "").toLowerCase().includes(q)
      );
    });
  }, [attachSearch, attachableBots]);

  const handleTogglePendingAttachBot = useCallback((item: BotRuntimeSummary) => {
    const handle = (item.bot.shortName || item.bot.name).trim();
    const role: BotAttachmentRole =
      item.bot.defaultAttachmentRole === "approver" ? "approver" : "collaborator";
    setPendingAttachedBots((prev) => {
      if (prev.some((entry) => entry.botId === item.bot.id)) {
        return prev.filter((entry) => entry.botId !== item.bot.id);
      }
      return [...prev, { botId: item.bot.id, handle, name: item.bot.name, role }];
    });
  }, []);

  const handleRemovePendingAttachBot = useCallback((targetBotId: string) => {
    setPendingAttachedBots((prev) => prev.filter((entry) => entry.botId !== targetBotId));
  }, []);

  const handleSendMessage = async () => {
    const text = draftMessage.trim();
    if (!text || !hostEntry?.sendBotMessage || !summary) return;
    setSending(true);
    try {
      if (
        pendingAttachedBots.length > 0 &&
        activeThread?.agentId &&
        typeof hostEntry.setAgentBots === "function"
      ) {
        let baseIds: string[] = [];
        let baseRoles: Record<string, BotAttachmentRole> = {};
        if (typeof hostEntry.getAgentBots === "function") {
          const currentAttached = await hostEntry
            .getAgentBots({
              agentId: activeThread.agentId,
              actorMemberId: effectiveActorMemberId ?? undefined,
            })
            .catch(() => null);
          if (currentAttached) {
            baseIds = [...currentAttached.attachedBotIds];
            baseRoles = { ...currentAttached.attachedBotRoles };
          }
        }
        const mergedIds = Array.from(
          new Set([...baseIds, ...pendingAttachedBots.map((entry) => entry.botId)]),
        );
        const mergedRoles: Record<string, BotAttachmentRole> = { ...baseRoles };
        for (const entry of pendingAttachedBots) {
          if (!mergedRoles[entry.botId]) {
            mergedRoles[entry.botId] = entry.role;
          }
        }
        await hostEntry.setAgentBots({
          agentId: activeThread.agentId,
          botIds: mergedIds,
          botRoles: mergedRoles,
          actorMemberId: effectiveActorMemberId ?? undefined,
        });
      }

      const missingMentions = pendingAttachedBots
        .map((entry) => `@${entry.handle}`)
        .filter((mention) => !text.includes(mention));
      const outboundText =
        missingMentions.length > 0 ? `${missingMentions.join(" ")} ${text}` : text;

      const res = await hostEntry.sendBotMessage({
        botId: summary.bot.id,
        ...(activeThread?.threadId ? { threadId: activeThread.threadId } : {}),
        actorMemberId: effectiveActorMemberId ?? undefined,
        text: outboundText,
      });
      setDraftMessage("");
      setPendingAttachedBots([]);
      if (activeDraftKey) {
        updateBotWorkbenchDraft(activeDraftKey, "");
      }
      if (res.threadId) {
        updateBotWorkbenchDraft(
          makeBotWorkbenchThreadDraftKey(targetHostId, botId, res.threadId),
          "",
        );
      }
      setSelectedThreadId(res.threadId);
      toast.show(t("bots.toastSent", { name: summary.bot.name }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSending(false);
    }
  };

  const runCreateThread = async (options?: {
    title?: string;
    rolloverFromThreadId?: string;
    closeModal?: boolean;
    successToast?: string;
  }): Promise<boolean> => {
    if (threadBusy || !hostEntry?.createBotThread || !summary) return false;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return false;
    }
    setThreadBusy(true);
    try {
      const res = await hostEntry.createBotThread({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        ...(options?.title?.trim() ? { title: options.title.trim() } : {}),
        ...(options?.rolloverFromThreadId
          ? { rolloverFromThreadId: options.rolloverFromThreadId }
          : {}),
      });
      if (options?.closeModal) {
        setNewThreadTitle("");
        setNewThreadOpen(false);
      }
      setViewingArchivedThreadId(null);
      setSelectedThreadId(res.thread.threadId);
      if (options?.successToast) {
        toast.show(options.successToast, { variant: "success" });
      }
      emitTeamBotsChanged();
      await loadData();
      return true;
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
      return false;
    } finally {
      setThreadBusy(false);
    }
  };

  const handleCreateThread = () =>
    runCreateThread({
      title: newThreadTitle,
      closeModal: true,
    });

  const handleRolloverThread = () =>
    activeThread
      ? runCreateThread({
          rolloverFromThreadId: activeThread.threadId,
          successToast: t("bots.toastThreadRolledOver"),
        })
      : Promise.resolve(false);

  const handleRenameThreadSubmit = async () => {
    const targetThread = renamingThread ?? activeThread;
    if (!hostEntry?.updateBotThread || !summary || !targetThread) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const nextTitle = renameTitleDraft.trim();
    if (!nextTitle) return;
    setThreadBusy(true);
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: targetThread.threadId,
        actorMemberId: effectiveActorMemberId,
        title: nextTitle,
      });
      setRenamingThread(null);
      toast.show(t("bots.toastThreadRenamed", { title: nextTitle }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleTogglePinThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    setThreadBusy(true);
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        pinned: !thread.pinnedAt,
      });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleBatchArchiveThreads = async (
    mode: { kind: "ids"; threadIds: readonly string[] } | { kind: "settled" },
  ) => {
    if (!hostEntry?.batchArchiveBotThreads || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    setThreadBusy(true);
    try {
      const res = await hostEntry.batchArchiveBotThreads({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        mode:
          mode.kind === "ids"
            ? { kind: "ids", threadIds: [...mode.threadIds] }
            : { kind: "settled" },
        reason: "user",
      });
      if (selectedThreadId && res.archivedThreadIds.includes(selectedThreadId)) {
        setSelectedThreadId("");
      }
      if (res.failed.length > 0) {
        toast.show(
          t("bots.toastThreadsBatchPartial", {
            archived: res.archivedThreadIds.length,
            failed: res.failed.length,
          }),
          { variant: "warning" },
        );
      } else {
        toast.show(t("bots.toastThreadsBatchArchived", { count: res.archivedThreadIds.length }), {
          variant: "success",
        });
      }
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleArchiveThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    setThreadBusy(true);
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        archived: true,
      });
      if (selectedThreadId === thread.threadId) {
        setSelectedThreadId("");
      }
      toast.show(t("bots.toastThreadArchived", { title: thread.title }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleRestoreThread = async (thread: BotThreadSummary) => {
    if (!hostEntry?.updateBotThread || !summary) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    setThreadBusy(true);
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: thread.threadId,
        actorMemberId: effectiveActorMemberId,
        archived: false,
      });
      setViewingArchivedThreadId(null);
      setArchivedModalOpen(false);
      setSelectedThreadId(thread.threadId);
      toast.show(t("bots.toastThreadRestored", { title: thread.title }), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleSyncActiveThreadMode = async () => {
    if (!hostEntry?.updateBotThread || !summary || !activeThread) return;
    if (!effectiveActorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    setThreadBusy(true);
    try {
      await hostEntry.updateBotThread({
        botId: summary.bot.id,
        threadId: activeThread.threadId,
        actorMemberId: effectiveActorMemberId,
        syncWritePolicyMode: true,
      });
      toast.show(t("bots.toastThreadModeSynced"), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  if (loading) {
    return (
      <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!summary || !brain || !hostEntry) {
    const enabledMembers = (hostEntry?.latestSnapshot?.members ?? []).filter((m) => m.enabled);
    if (loadError === "permission_denied") {
      return (
        <View style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}>
          <Icon name="Lock" size={28} color={theme.colors.statusWarning} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 15,
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {t("bots.permissionDeniedTitle")}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 12,
              textAlign: "center",
              maxWidth: 360,
            }}
          >
            {t("bots.permissionDeniedBody")}
          </Text>
          {enabledMembers.length > 0 ? (
            <View style={styles.identityPickerBlock}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.selectIdentityToView")}
              </Text>
              <View style={styles.identityPickerRow}>
                {enabledMembers.map((member) => (
                  <Pressable
                    key={member.id}
                    accessibilityRole="button"
                    onPress={() => setDefaultMemberId(member.id)}
                    style={[
                      styles.identityChip,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}
                    >
                      {member.name} (@{member.id})
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      );
    }
    return (
      <View style={[styles.emptyScreen, { backgroundColor: theme.colors.surface0 }]}>
        <Icon name="Bot" size={28} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          {t("bots.workbenchNotFound")}
        </Text>
      </View>
    );
  }

  const bot = brain.bot;
  const evolutionProposals = brain.evolutionProposals ?? [];
  const pendingSetupCount = evolutionProposals.filter(
    (p) => p.status === "pending" && (p.target === "soul" || p.target === "agents"),
  ).length;
  const pendingKnowledgeCount = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "knowledge",
  ).length;
  const pendingSkillCount = evolutionProposals.filter(
    (p) => p.status === "pending" && p.target === "private_skill",
  ).length;
  let statusLabel = t("bots.statusIdle");
  if (summary.status === "waiting_permission") {
    statusLabel = t("bots.statusWaitingPermission");
  } else if (summary.status === "needs_input") {
    statusLabel = t("bots.statusNeedsInput");
  } else if (summary.status === "error") {
    statusLabel = t("bots.statusError");
  } else if (summary.status === "running") {
    statusLabel =
      (summary.delegatedRunningCount ?? 0) > 0
        ? t("bots.statusDelegated")
        : t("bots.statusRunning");
  } else if (summary.status === "unread") {
    statusLabel =
      summary.unreadCount > 1
        ? t("bots.statusUnreadCount", { count: summary.unreadCount })
        : t("bots.statusUnread");
  } else if (summary.status === "paused") {
    statusLabel = t("bots.statusPaused");
  }
  let scopeLabel = t("bots.scopePersonal");
  if (bot.scope === "team") {
    scopeLabel = bot.teamSlug ? `${t("bots.scopeTeam")}: @${bot.teamSlug}` : t("bots.scopeTeam");
  }
  const splitConfiguredModel = splitBotProviderSpec(bot.provider, bot.model);
  const modelSummaryText = formatBotModelSummary({
    provider: splitConfiguredModel.provider ?? null,
    model: splitConfiguredModel.model ?? null,
    thinkingOptionId: bot.thinkingOptionId,
    catalog: hostProviders,
    defaultLabel: t("bots.workbenchModelDefault"),
  });
  const modelBadgeText = t("bots.workbenchModelBadgeLabel", { model: modelSummaryText });
  const activeThreadModelDrift =
    !viewingArchivedThread && activeThread
      ? detectBotThreadModelDrift({
          configuredProvider: bot.provider,
          configuredModel: bot.model,
          configuredThinkingOptionId: bot.thinkingOptionId,
          liveProvider: activeThread.liveProvider,
          liveModel: activeThread.liveModel,
          liveThinkingOptionId: activeThread.liveThinkingOptionId,
          catalog: hostProviders,
          defaultLabel: t("bots.workbenchModelDefault"),
        })
      : { drifted: false, configuredSummary: null, liveSummary: null };
  const activeThreadModeDrift =
    !viewingArchivedThread && activeThread
      ? detectBotThreadModeDrift({
          writePolicy: bot.guardrails.writePolicy,
          liveModeId: activeThread.liveModeId,
          availableModeIds: activeThread.liveAvailableModeIds,
        })
      : { drifted: false, direction: null, liveModeId: null };
  let activePolicyLabel = t("bots.writePolicyAuto");
  if (bot.guardrails.writePolicy === "confirm") {
    activePolicyLabel = t("bots.writePolicyConfirm");
  } else if (bot.guardrails.writePolicy === "safe-auto") {
    activePolicyLabel = t("bots.writePolicySafeAuto");
  }
  const guardrail = brain.guardrailStatus ?? null;
  const budgetRatio =
    guardrail && guardrail.dailyBudgetUsd > 0
      ? guardrail.dailySpentUsd / guardrail.dailyBudgetUsd
      : 0;
  let budgetColor = theme.colors.foregroundMuted;
  if (guardrail?.pausedByGuardrail || budgetRatio >= 1) {
    budgetColor = theme.colors.statusDanger;
  } else if (budgetRatio >= 0.75) {
    budgetColor = theme.colors.statusWarning;
  }
  const openTriggersInspector = () => {
    selectInspectorTab("runtime");
    setInspectorOpenPersisted(true);
    setMobileTab("runtime");
  };

  const handleSelectComposerModel = async (providerId: string, modelId: string) => {
    if (!hostEntry?.updateBot || !summary || !effectiveActorMemberId) return;
    setThreadBusy(true);
    try {
      const nextThinking = resolveNextThinkingOptionId({
        nextProvider: providerId,
        nextModel: modelId,
        currentThinkingOptionId: summary.bot.thinkingOptionId ?? null,
        catalog: hostProviders,
      });
      const payload = buildBotModelSubmitPayload({
        mode: "custom",
        provider: providerId,
        model: modelId,
        thinkingOptionId: nextThinking,
        isEditing: true,
      });
      await hostEntry.updateBot({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        provider: payload.provider,
        model: payload.model,
        thinkingOptionId: payload.thinkingOptionId,
      });
      setModelPickerOpen(false);
      if (activeThread && hostEntry.createBotThread) {
        await hostEntry
          .createBotThread({
            botId: summary.bot.id,
            actorMemberId: effectiveActorMemberId,
            rolloverFromThreadId: activeThread.threadId,
          })
          .then((res) => {
            setViewingArchivedThreadId(null);
            setSelectedThreadId(res.thread.threadId);
          });
        toast.show(t("bots.toastModelAppliedNewThread"), { variant: "success" });
      } else {
        toast.show(t("bots.toastUpdatedModelNextThread", { name: summary.bot.name }), {
          variant: "success",
        });
      }
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const handleSelectComposerWritePolicy = async (nextPolicy: BotWritePolicy) => {
    if (!hostEntry?.updateBot || !summary || !effectiveActorMemberId) return;
    setThreadBusy(true);
    try {
      await hostEntry.updateBot({
        botId: summary.bot.id,
        actorMemberId: effectiveActorMemberId,
        guardrails: {
          ...summary.bot.guardrails,
          writePolicy: nextPolicy,
        },
      });
      if (activeThread && hostEntry.updateBotThread) {
        await hostEntry.updateBotThread({
          botId: summary.bot.id,
          threadId: activeThread.threadId,
          actorMemberId: effectiveActorMemberId,
          syncWritePolicyMode: true,
        });
      }
      setModePickerOpen(false);
      toast.show(t("bots.toastModeUpdated"), { variant: "success" });
      emitTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setThreadBusy(false);
    }
  };

  const renderChatPane = () => (
    <View style={styles.chatPane}>
      {viewingArchivedThread ? (
        <View
          style={[
            styles.archivedBanner,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="Archive" size={12} color={theme.colors.statusWarning} />
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
            {t("bots.threadArchivedBanner", { title: viewingArchivedThread.title })}
            {viewingArchivedThread.archivedReason === "paseo_archived"
              ? ` · ${t("bots.threadPaseoArchivedBadge")}`
              : ""}
          </Text>
          {viewingArchivedThread.archivedReason !== "paseo_archived" ? (
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => void handleRestoreThread(viewingArchivedThread)}
              style={[
                styles.smallPillBtn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
                {t("bots.restoreThreadAction")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => setViewingArchivedThreadId(null)}
            style={[
              styles.smallPillBtn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
              {t("bots.backToActiveAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!viewingArchivedThread && guardrail?.pausedByGuardrail ? (
        <View
          style={[
            styles.archivedBanner,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="ShieldAlert" size={12} color={theme.colors.statusDanger} />
          <Text
            numberOfLines={2}
            style={{ color: theme.colors.statusDanger, fontSize: 11, flex: 1 }}
          >
            {t("bots.pausedAutoOnlyBanner")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={openTriggersInspector}
            style={[
              styles.smallPillBtn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
              {t("bots.openTriggersAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!viewingArchivedThread &&
      activeThreadModelDrift.drifted &&
      activeThreadModelDrift.liveSummary &&
      activeThreadModelDrift.configuredSummary ? (
        <View
          style={[
            styles.archivedBanner,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="Cpu" size={12} color={theme.colors.statusWarning} />
          <Text numberOfLines={3} style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
            {t("bots.threadModelDriftBanner", {
              live: activeThreadModelDrift.liveSummary,
              configured: activeThreadModelDrift.configuredSummary,
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={threadBusy}
            hitSlop={4}
            onPress={() => void handleRolloverThread()}
            style={[
              styles.smallPillBtn,
              styles.compactPillBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity: threadBusy ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
              {t("bots.threadModelDriftApply")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!viewingArchivedThread &&
      activeThreadModeDrift.drifted &&
      activeThreadModeDrift.direction === "stricter" &&
      activeThreadModeDrift.liveModeId ? (
        <View
          style={[
            styles.archivedBanner,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="ShieldAlert" size={12} color={theme.colors.statusWarning} />
          <Text numberOfLines={3} style={{ color: theme.colors.foreground, fontSize: 11, flex: 1 }}>
            {t("bots.threadModeDriftBanner", {
              live: activeThreadModeDrift.liveModeId,
              policy: activePolicyLabel,
            })}
          </Text>
          {brain.canEdit ? (
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              hitSlop={4}
              onPress={() => void handleSyncActiveThreadMode()}
              style={[
                styles.smallPillBtn,
                styles.compactPillBtn,
                {
                  backgroundColor: theme.colors.accent,
                  borderColor: theme.colors.accent,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
                {t("bots.threadModeDriftSync")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!viewingArchivedThread && bot.scope === "team" ? (
        <View
          style={[
            styles.teamBanner,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <Icon name="Users" size={12} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
            {t("bots.teamAttributionHint", { id: effectiveActorMemberId ?? bot.ownerMemberId })}
          </Text>
        </View>
      ) : null}

      <View style={styles.chatBody}>
        {OptionalAgentChat && displayedThread?.agentId ? (
          <OptionalAgentChat
            agentId={displayedThread.agentId}
            composer={bot.scope === "team" || Boolean(viewingArchivedThread) ? false : undefined}
          />
        ) : (
          <View style={styles.chatFallback}>
            <Icon name="MessageSquare" size={24} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {displayedThread
                ? t("bots.chatFallbackTitle", { agentId: displayedThread.agentId })
                : bot.name}
            </Text>
            {bot.description ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {bot.description}
              </Text>
            ) : null}
            {displayedThread?.agentId && navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.openAgent({
                    agentId: displayedThread.agentId,
                    serverId: targetHostId,
                  })
                }
                style={[
                  styles.secondaryBtn,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                  {t("bots.openNativeAgentAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>

      {!viewingArchivedThread ? (
        <View
          testID="bot-composer-controls"
          style={[
            styles.composerControlsBar,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          <Pressable
            testID="bot-composer-model-chip"
            accessibilityRole="button"
            disabled={!brain.canEdit || threadBusy}
            onPress={() => setModelPickerOpen(true)}
            style={[
              styles.composerChip,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: activeThreadModelDrift.drifted
                  ? theme.colors.statusWarning
                  : theme.colors.border,
                opacity: !brain.canEdit || threadBusy ? 0.65 : 1,
              },
            ]}
          >
            <Icon
              name="Cpu"
              size={11}
              color={
                activeThreadModelDrift.drifted ? theme.colors.statusWarning : theme.colors.accent
              }
            />
            <Text
              numberOfLines={1}
              style={[styles.composerChipText, { color: theme.colors.foreground }]}
            >
              {activeThreadModelDrift.drifted && activeThreadModelDrift.liveSummary
                ? activeThreadModelDrift.liveSummary
                : modelSummaryText}
            </Text>
            {brain.canEdit ? (
              <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
            ) : null}
          </Pressable>
          <Pressable
            testID="bot-composer-mode-chip"
            accessibilityRole="button"
            disabled={!brain.canEdit || threadBusy}
            onPress={() => setModePickerOpen(true)}
            style={[
              styles.composerChip,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: activeThreadModeDrift.drifted
                  ? theme.colors.statusWarning
                  : theme.colors.border,
                opacity: !brain.canEdit || threadBusy ? 0.65 : 1,
              },
            ]}
          >
            <Icon
              name={activeThreadModeDrift.drifted ? "ShieldAlert" : "SlidersHorizontal"}
              size={11}
              color={
                activeThreadModeDrift.drifted
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted
              }
            />
            <Text
              numberOfLines={1}
              style={[styles.composerChipText, { color: theme.colors.foreground }]}
            >
              {activeThreadModeDrift.drifted && activeThreadModeDrift.liveModeId
                ? `${activePolicyLabel} · ${activeThreadModeDrift.liveModeId}`
                : activePolicyLabel}
            </Text>
            {brain.canEdit ? (
              <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
            ) : null}
          </Pressable>
          {typeof hostEntry.listBots === "function" ? (
            <Pressable
              testID="bot-composer-attach-btn"
              accessibilityRole="button"
              accessibilityLabel={t("bots.composerBtnA11y")}
              disabled={threadBusy || sending}
              onPress={() => setAttachModalOpen(true)}
              style={[
                styles.composerChip,
                {
                  backgroundColor:
                    pendingAttachedBots.length > 0 ? theme.colors.surface2 : theme.colors.surface0,
                  borderColor:
                    pendingAttachedBots.length > 0 ? theme.colors.accent : theme.colors.border,
                  opacity: threadBusy || sending ? 0.65 : 1,
                },
              ]}
            >
              <Icon
                name="Bot"
                size={11}
                color={
                  pendingAttachedBots.length > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                numberOfLines={1}
                style={[styles.composerChipText, { color: theme.colors.foreground }]}
              >
                {pendingAttachedBots.length > 0
                  ? t("bots.composerCountBtn", { count: pendingAttachedBots.length })
                  : t("bots.composerAddBtn")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!viewingArchivedThread && pendingAttachedBots.length > 0 ? (
        <View
          testID="bot-composer-attached-pills"
          style={[
            styles.attachedPillsRow,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          {pendingAttachedBots.map((entry) => (
            <View
              key={entry.botId}
              testID={`bot-composer-attached-pill-${entry.botId}`}
              style={[
                styles.attachedPill,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.accent },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}
              >
                @{entry.handle}
              </Text>
              <Pressable
                testID={`bot-composer-attached-remove-${entry.botId}`}
                accessibilityRole="button"
                accessibilityLabel={entry.name}
                hitSlop={4}
                onPress={() => handleRemovePendingAttachBot(entry.botId)}
                style={styles.attachedPillRemove}
              >
                <Icon name="X" size={10} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      {!viewingArchivedThread &&
      (!OptionalAgentChat || !displayedThread?.agentId || bot.scope === "team") ? (
        <View
          style={[
            styles.composerBar,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          <TextInput
            value={draftMessage}
            onChangeText={handleDraftChange}
            placeholder={t("bots.composerPlaceholder", { name: bot.name })}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.composerInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={sending || !draftMessage.trim()}
            onPress={() => void handleSendMessage()}
            style={[
              styles.sendBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: sending || !draftMessage.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: "#ffffff", fontSize: 12, fontWeight: "600" }}>
              {t("bots.sendAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const modelBadgeNode = brain.canEdit ? (
    <Pressable
      accessibilityRole="button"
      hitSlop={6}
      onPress={() => setEditorOpen(true)}
      style={[
        styles.modelBadgeRow,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Cpu" size={10} color={theme.colors.accent} />
      <Text
        numberOfLines={1}
        style={[styles.modelBadgeText, { color: theme.colors.foregroundMuted }]}
      >
        {modelBadgeText}
      </Text>
    </Pressable>
  ) : (
    <View
      style={[
        styles.modelBadgeRow,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Cpu" size={10} color={theme.colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={[styles.modelBadgeText, { color: theme.colors.foregroundMuted }]}
      >
        {modelBadgeText}
      </Text>
    </View>
  );

  const renderHeaderIdentity = (compactMode: boolean) => (
    <View style={compactMode ? styles.headerLeftCompact : styles.headerLeft}>
      <BotAvatar
        avatar={bot.avatar}
        avatarDataUri={summary.avatarDataUri}
        size={34}
        status={summary.status}
        scope={bot.scope}
        hostId={targetHostId}
        showBadges={false}
        theme={theme}
      />
      <View style={compactMode ? styles.headerMetaCompact : styles.headerMeta}>
        <Text numberOfLines={1} style={[styles.headerName, { color: theme.colors.foreground }]}>
          {bot.name}
        </Text>
        <Text numberOfLines={1} style={[styles.headerSub, { color: theme.colors.foregroundMuted }]}>
          {scopeLabel} · {hostDisplayName} · {statusLabel}
        </Text>
        {modelBadgeNode}
      </View>
    </View>
  );

  const activeThreadLabel = displayedThread?.title ?? bot.name;
  const activeThreadDotColor = displayedThread
    ? resolveThreadStatusColor(displayedThread.liveStatus, displayedThread.unread, theme)
    : null;
  const otherThreadAttention = threads.some(
    (thr) =>
      thr.threadId !== activeThread?.threadId &&
      (thr.liveStatus === "waiting_permission" ||
        thr.liveStatus === "needs_input" ||
        thr.liveStatus === "error" ||
        thr.liveStatus === "unread" ||
        thr.unread === true ||
        (thr.pendingPermissions ?? 0) > 0),
  );

  const renderThreadPickerTrigger = (compactMode: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("bots.threadPickerTriggerA11y", { title: activeThreadLabel })}
      hitSlop={compactMode ? 4 : undefined}
      onPress={() => setThreadPickerOpen(true)}
      style={[
        styles.threadPickerBtn,
        compactMode ? styles.threadPickerBtnCompact : undefined,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: otherThreadAttention ? theme.colors.statusWarning : theme.colors.border,
        },
      ]}
    >
      {activeThreadDotColor ? (
        <View style={[styles.threadStatusDot, { backgroundColor: activeThreadDotColor }]} />
      ) : null}
      {displayedThread?.pinnedAt && !viewingArchivedThread ? (
        <Icon name="Pin" size={11} color={theme.colors.accent} />
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          fontSize: compactMode ? 12 : 12,
          fontWeight: "500",
          flexShrink: 1,
          color: theme.colors.foreground,
        }}
      >
        {activeThreadLabel}
      </Text>
      {threads.length > 0 ? (
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
          ({threads.length})
        </Text>
      ) : null}
      {otherThreadAttention ? (
        <View style={[styles.threadStatusDot, { backgroundColor: theme.colors.statusWarning }]} />
      ) : null}
      <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
    </Pressable>
  );

  const budgetPillNode =
    guardrail && guardrail.dailyBudgetUsd > 0 ? (
      <Pressable
        key="budget"
        accessibilityRole="button"
        hitSlop={4}
        onPress={openTriggersInspector}
        style={[
          styles.headerBtn,
          layout.compact ? styles.headerBtnCompact : undefined,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Text style={{ color: budgetColor, fontSize: 11, fontWeight: "600" }}>
          {t("bots.budgetPillLabel", {
            spent: guardrail.dailySpentUsd.toFixed(2),
            budget: guardrail.dailyBudgetUsd.toFixed(2),
          })}
        </Text>
      </Pressable>
    ) : (
      <Pressable
        key="budget"
        accessibilityRole="button"
        accessibilityLabel={t("bots.openTriggersAction")}
        hitSlop={4}
        onPress={openTriggersInspector}
        style={[
          styles.headerBtn,
          layout.compact ? styles.headerBtnCompact : undefined,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.tabRuntime")}
        </Text>
      </Pressable>
    );

  const settingsBtnNode = brain.canEdit ? (
    <Pressable
      key="settings"
      accessibilityRole="button"
      accessibilityLabel={t("bots.editBotTitle", { name: bot.name })}
      hitSlop={4}
      onPress={() => setEditorOpen(true)}
      style={[
        styles.headerBtn,
        layout.compact ? styles.headerBtnCompact : undefined,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Icon name="Settings" size={14} color={theme.colors.foreground} />
    </Pressable>
  ) : null;

  const inspectorToggleBtnNode = (
    <Pressable
      key="inspector"
      accessibilityRole="button"
      onPress={() => setInspectorOpenPersisted(!inspectorOpen)}
      style={[
        styles.headerBtn,
        {
          backgroundColor: inspectorOpen ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: inspectorOpen ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
        {t("bots.inspectorToggle")}
      </Text>
    </Pressable>
  );

  const moreActionsBtnNode = (
    <Pressable
      key="more"
      accessibilityRole="button"
      accessibilityLabel={t("bots.threadActionsMenu")}
      disabled={threadBusy}
      onPress={() => setThreadActionsOpen(true)}
      style={[
        styles.headerBtn,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          opacity: threadBusy ? 0.5 : 1,
        },
      ]}
    >
      <Icon name="MoreHorizontal" size={14} color={theme.colors.foreground} />
    </Pressable>
  );

  const desktopBotActionNodes = [
    budgetPillNode,
    settingsBtnNode,
    inspectorToggleBtnNode,
    moreActionsBtnNode,
  ]
    .filter((node): node is React.ReactElement => node !== null)
    .slice(0, MAX_TOPBAR_BOT_ACTIONS);

  const hasCompactThreadActions = Boolean(
    (activeThread && !viewingArchivedThread) || archivedThreads.length > 0,
  );

  const renderHeader = () => {
    if (layout.compact) {
      return (
        <View
          style={[
            styles.headerBarCompact,
            { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
          ]}
        >
          <View style={styles.headerTopRowCompact}>
            {renderHeaderIdentity(true)}
            <View style={styles.headerCompactActions}>
              {guardrail && guardrail.dailyBudgetUsd > 0 ? budgetPillNode : null}
              {settingsBtnNode}
            </View>
          </View>

          <View style={styles.mobileThreadsRow}>
            {renderThreadPickerTrigger(true)}
            <View style={styles.mobileThreadPinnedActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bots.newThreadAction")}
                hitSlop={4}
                onPress={() => setNewThreadOpen(true)}
                style={[
                  styles.headerBtn,
                  styles.headerBtnCompact,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Plus" size={14} color={theme.colors.foreground} />
              </Pressable>
              {hasCompactThreadActions ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("bots.threadActionsMenu")}
                  hitSlop={4}
                  disabled={threadBusy}
                  onPress={() => setThreadActionsOpen(true)}
                  style={[
                    styles.headerBtn,
                    styles.headerBtnCompact,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="SlidersHorizontal" size={14} color={theme.colors.foreground} />
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      );
    }

    return (
      <View
        style={[
          styles.headerBar,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        {renderHeaderIdentity(false)}
        <View style={styles.headerRight}>
          {renderThreadPickerTrigger(false)}
          <View testID="bot-workbench-topbar-bot-actions" style={styles.headerRightActions}>
            {desktopBotActionNodes}
          </View>
        </View>
      </View>
    );
  };

  const renderDesktopInspectorInner = () => (
    <>
      <View
        style={[
          styles.inspectorHeaderRow,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.inspectorTabBar}
          contentContainerStyle={styles.inspectorTabBarContent}
        >
          {BOT_CANONICAL_INSPECTOR_TABS.map((tabId) => {
            const active = inspectorTab === tabId;
            let label = t("bots.tabRuntime");
            if (tabId === "setup") {
              label =
                pendingSetupCount > 0
                  ? `${t("bots.tabSetup")} (${pendingSetupCount})`
                  : t("bots.tabSetup");
            } else if (tabId === "knowledge") {
              label =
                pendingKnowledgeCount > 0
                  ? `${t("bots.tabKnowledge")} (${pendingKnowledgeCount})`
                  : t("bots.tabKnowledge");
            } else if (tabId === "memory") {
              label = t("bots.tabMemory");
            } else if (tabId === "capabilities") {
              label =
                pendingSkillCount > 0
                  ? `${t("bots.tabCapabilities")} (${pendingSkillCount})`
                  : t("bots.tabCapabilities");
            }
            return (
              <Pressable
                key={tabId}
                accessibilityRole="button"
                onPress={() => selectInspectorTab(tabId)}
                style={[
                  styles.inspectorTabBtn,
                  active
                    ? {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.accent,
                      }
                    : { borderColor: "transparent" },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? "600" : "400",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("bots.inspectorCloseA11y")}
          hitSlop={4}
          onPress={() => setInspectorOpenPersisted(false)}
          style={[styles.inspectorCloseBtn, { borderColor: theme.colors.border }]}
        >
          <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <BotInspectorPanels
        activeTab={inspectorTab}
        theme={theme}
        hostEntry={hostEntry}
        bot={bot}
        actorMemberId={effectiveActorMemberId}
        canEdit={brain.canEdit}
        soulMarkdown={brain.soulMarkdown}
        agentsMarkdown={brain.agentsMarkdown}
        agentsIsDefault={brain.agentsIsDefault}
        userMarkdown={brain.userMarkdown}
        inheritedProfileScope={brain.inheritedProfileScope}
        inheritedProfileId={brain.inheritedProfileId}
        inheritedProfileMarkdown={brain.inheritedProfileMarkdown}
        knowledgeDocs={brain.knowledgeDocs}
        coreMemoryMarkdown={brain.coreMemoryMarkdown}
        coreMemoryBytes={brain.coreMemoryBytes}
        memoryDocs={brain.memoryDocs}
        mcpTemplates={brain.mcpTemplates}
        configuredSecretKeys={brain.configuredSecretKeys}
        skills={brain.skills}
        evolutionProposals={evolutionProposals}
        guardrailStatus={brain.guardrailStatus}
        recentRuns={brain.recentRuns}
        onRefreshBrain={refreshBrainAndNotifyDock}
        onRolloverThread={activeThread ? handleRolloverThread : undefined}
        threadBusy={threadBusy}
      />
    </>
  );

  const isOverlayInspector = desktopSplitWidth > 0 && desktopSplitWidth < 1100;

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
      {renderHeader()}

      {layout.compact ? (
        <>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={[
              styles.mobileTabsRow,
              { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
            ]}
            contentContainerStyle={styles.mobileTabsContent}
          >
            {(["chat", ...BOT_CANONICAL_INSPECTOR_TABS] as const).map((tabId) => {
              const active = mobileTab === tabId;
              let label = t("bots.tabRuntime");
              if (tabId === "chat") {
                label = t("bots.tabChat");
              } else if (tabId === "setup") {
                label =
                  pendingSetupCount > 0
                    ? `${t("bots.tabSetup")} (${pendingSetupCount})`
                    : t("bots.tabSetup");
              } else if (tabId === "knowledge") {
                label =
                  pendingKnowledgeCount > 0
                    ? `${t("bots.tabKnowledge")} (${pendingKnowledgeCount})`
                    : t("bots.tabKnowledge");
              } else if (tabId === "memory") {
                label = t("bots.tabMemory");
              } else if (tabId === "capabilities") {
                label =
                  pendingSkillCount > 0
                    ? `${t("bots.tabCapabilities")} (${pendingSkillCount})`
                    : t("bots.tabCapabilities");
              }
              return (
                <Pressable
                  key={tabId}
                  accessibilityRole="button"
                  onPress={() => setMobileTab(tabId)}
                  style={[
                    styles.mobileTabBtn,
                    active
                      ? { borderBottomColor: theme.colors.accent, borderBottomWidth: 2 }
                      : null,
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? "600" : "400",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={styles.bodyFlex}>
            {mobileTab === "chat" ? (
              renderChatPane()
            ) : (
              <BotInspectorPanels
                activeTab={mobileTab}
                theme={theme}
                hostEntry={hostEntry}
                bot={bot}
                actorMemberId={effectiveActorMemberId}
                canEdit={brain.canEdit}
                soulMarkdown={brain.soulMarkdown}
                agentsMarkdown={brain.agentsMarkdown}
                agentsIsDefault={brain.agentsIsDefault}
                userMarkdown={brain.userMarkdown}
                inheritedProfileScope={brain.inheritedProfileScope}
                inheritedProfileId={brain.inheritedProfileId}
                inheritedProfileMarkdown={brain.inheritedProfileMarkdown}
                knowledgeDocs={brain.knowledgeDocs}
                coreMemoryMarkdown={brain.coreMemoryMarkdown}
                coreMemoryBytes={brain.coreMemoryBytes}
                memoryDocs={brain.memoryDocs}
                mcpTemplates={brain.mcpTemplates}
                configuredSecretKeys={brain.configuredSecretKeys}
                skills={brain.skills}
                evolutionProposals={evolutionProposals}
                guardrailStatus={brain.guardrailStatus}
                recentRuns={brain.recentRuns}
                onRefreshBrain={refreshBrainAndNotifyDock}
                onRolloverThread={activeThread ? handleRolloverThread : undefined}
                threadBusy={threadBusy}
              />
            )}
          </View>
        </>
      ) : (
        <View style={styles.desktopSplit} onLayout={handleDesktopSplitLayout}>
          <View style={styles.desktopLeft}>{renderChatPane()}</View>
          {inspectorOpen && isOverlayInspector ? (
            <View style={styles.inspectorOverlayLayer} pointerEvents="box-none">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("bots.inspectorCloseA11y")}
                onPress={() => setInspectorOpenPersisted(false)}
                style={styles.inspectorBackdrop}
              />
              <View
                style={[
                  styles.desktopRight,
                  styles.desktopRightOverlay,
                  {
                    borderLeftColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                {renderDesktopInspectorInner()}
              </View>
            </View>
          ) : null}
          {inspectorOpen && !isOverlayInspector ? (
            <View
              style={[
                styles.desktopRight,
                { borderLeftColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              {renderDesktopInspectorInner()}
            </View>
          ) : null}
        </View>
      )}

      <Modal
        open={newThreadOpen}
        onOpenChange={(open) => {
          if (!threadBusy) {
            setNewThreadOpen(open);
          }
        }}
        title={t("bots.menuNewThread")}
        icon={<Icon name="MessageSquarePlus" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <TextInput
            value={newThreadTitle}
            onChangeText={setNewThreadTitle}
            editable={!threadBusy}
            placeholder={t("bots.newThreadPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.modalInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />
          <View style={styles.modalActions}>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => setNewThreadOpen(false)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => void handleCreateThread()}
              style={[
                styles.sendBtn,
                { backgroundColor: theme.colors.accent, opacity: threadBusy ? 0.6 : 1 },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>
                {threadBusy ? t("bots.creatingThreadAction") : t("bots.createThreadAction")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>

      <ThreadPickerModal
        open={threadPickerOpen}
        onOpenChange={setThreadPickerOpen}
        theme={theme}
        threads={threads}
        archivedCount={archivedThreads.length}
        activeThreadId={activeThread?.threadId ?? null}
        viewingArchivedThread={viewingArchivedThread}
        isTeamBot={bot.scope === "team"}
        busy={threadBusy}
        hasBatchArchive={typeof hostEntry.batchArchiveBotThreads === "function"}
        onSelectThread={(thr) => {
          if (activeThread?.threadId === thr.threadId && activeThreadIsUnread) {
            markedReadKeyRef.current = "";
          }
          setViewingArchivedThreadId(null);
          setSelectedThreadId(thr.threadId);
          setThreadPickerOpen(false);
        }}
        onCreateThread={() => {
          setThreadPickerOpen(false);
          setNewThreadOpen(true);
        }}
        onTogglePin={(thr) => {
          void handleTogglePinThread(thr);
        }}
        onRenameThread={(thr) => {
          setThreadPickerOpen(false);
          setRenameTitleDraft(thr.title);
          setRenamingThread(thr);
        }}
        onArchiveThread={(thr) => {
          void handleArchiveThread(thr);
        }}
        onBatchArchiveIds={(threadIds) => {
          void handleBatchArchiveThreads({ kind: "ids", threadIds });
        }}
        onBatchArchiveSettled={() => {
          void handleBatchArchiveThreads({ kind: "settled" });
        }}
        onOpenArchived={() => {
          setThreadPickerOpen(false);
          setArchivedModalOpen(true);
        }}
      />

      <Modal
        open={renamingThread !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenamingThread(null);
          }
        }}
        title={t("bots.renameThreadTitle")}
        icon={<Icon name="Pencil" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <TextInput
            value={renameTitleDraft}
            onChangeText={setRenameTitleDraft}
            placeholder={t("bots.newThreadPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.modalInput,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          />
          <View style={styles.modalActions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRenamingThread(null)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy || !renameTitleDraft.trim()}
              onPress={() => void handleRenameThreadSubmit()}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: threadBusy || !renameTitleDraft.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>
                {t("bots.renameThreadSave")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={threadActionsOpen}
        onOpenChange={setThreadActionsOpen}
        title={t("bots.threadActionsTitle")}
        icon={<Icon name="SlidersHorizontal" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View style={styles.threadActionList}>
            {displayedThread?.agentId && navigation?.openAgent ? (
              <Pressable
                testID="bot-workbench-open-native-action"
                accessibilityRole="button"
                onPress={() => {
                  setThreadActionsOpen(false);
                  navigation.openAgent({
                    agentId: displayedThread.agentId,
                    serverId: targetHostId,
                  });
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="ExternalLink" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                  {t("bots.openNativeAgentAction")}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={threadBusy}
              onPress={() => {
                setThreadActionsOpen(false);
                setNewThreadOpen(true);
              }}
              style={[
                styles.threadActionRow,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  opacity: threadBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={14} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                {t("bots.newThreadAction")}
              </Text>
            </Pressable>
            {activeThread && !viewingArchivedThread ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleTogglePinThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Pin"
                    size={14}
                    color={activeThread.pinnedAt ? theme.colors.accent : theme.colors.foreground}
                  />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {activeThread.pinnedAt
                      ? t("bots.threadUnpinAction")
                      : t("bots.threadPinAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    setRenameTitleDraft(activeThread.title);
                    setRenamingThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Pencil" size={14} color={theme.colors.foreground} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.renameThreadAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleRolloverThread();
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                    {t("bots.rolloverThreadAction")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => {
                    setThreadActionsOpen(false);
                    void handleArchiveThread(activeThread);
                  }}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: threadBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Archive" size={14} color={theme.colors.statusWarning} />
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: 14,
                      fontWeight: "500",
                    }}
                  >
                    {t("bots.archiveThreadAction")}
                  </Text>
                </Pressable>
              </>
            ) : null}
            {archivedThreads.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setThreadActionsOpen(false);
                  setArchivedModalOpen(true);
                }}
                style={[
                  styles.threadActionRow,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Archive" size={14} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
                  {t("bots.archivedThreadsAction", { count: archivedThreads.length })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={archivedModalOpen}
        onOpenChange={setArchivedModalOpen}
        title={t("bots.archivedThreadsTitle")}
        icon={<Icon name="Archive" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          {archivedThreads.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {t("bots.archivedThreadsEmpty")}
            </Text>
          ) : (
            <View style={styles.archivedList}>
              {archivedThreads.map((thr) => {
                const isPaseoArchived = thr.archivedReason === "paseo_archived";
                let subLabel = (thr.archivedAt ?? thr.lastActivityAt)
                  .slice(0, 16)
                  .replace("T", " ");
                if (isPaseoArchived) {
                  subLabel = t("bots.threadPaseoArchivedBadge");
                } else if (thr.archivedReason === "auto_stale") {
                  subLabel = t("bots.threadAutoStaleBadge");
                }
                return (
                  <View
                    key={thr.threadId}
                    style={[
                      styles.archivedRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.archivedRowMeta}>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                      >
                        {thr.title}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                        {subLabel}
                      </Text>
                    </View>
                    <View style={styles.archivedRowActions}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          setViewingArchivedThreadId(thr.threadId);
                          setArchivedModalOpen(false);
                        }}
                        style={[
                          styles.smallPillBtn,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                          {t("bots.viewThreadAction")}
                        </Text>
                      </Pressable>
                      {!isPaseoArchived ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={threadBusy}
                          onPress={() => void handleRestoreThread(thr)}
                          style={[
                            styles.smallPillBtn,
                            {
                              backgroundColor: theme.colors.accent,
                              borderColor: theme.colors.accent,
                            },
                          ]}
                        >
                          <Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "600" }}>
                            {t("bots.restoreThreadAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </Modal.Content>
      </Modal>

      <Modal
        open={modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        title={t("bots.composerModelModalTitle")}
        icon={<Icon name="Cpu" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View style={styles.threadActionList}>
            {activeThreadModelDrift.drifted && activeThread ? (
              <Pressable
                accessibilityRole="button"
                disabled={threadBusy}
                onPress={() => {
                  setModelPickerOpen(false);
                  void handleRolloverThread();
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.accent,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                  {t("bots.threadModelDriftApply")} ({activeThreadModelDrift.configuredSummary})
                </Text>
              </Pressable>
            ) : null}
            {hostProviders
              .filter((prov) => prov.available || prov.provider === splitConfiguredModel.provider)
              .map((prov) =>
                (prov.modelOptions ?? []).map((opt) => {
                  const selected =
                    prov.provider === splitConfiguredModel.provider &&
                    opt.id === splitConfiguredModel.model;
                  return (
                    <Pressable
                      key={`${prov.provider}:${opt.id}`}
                      accessibilityRole="button"
                      disabled={threadBusy}
                      onPress={() => void handleSelectComposerModel(prov.provider, opt.id)}
                      style={[
                        styles.threadActionRow,
                        {
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          color: theme.colors.foreground,
                          fontSize: 13,
                          fontWeight: selected ? "600" : "400",
                        }}
                      >
                        {prov.label} · {opt.label || opt.id}
                      </Text>
                      {selected ? (
                        <Icon name="Check" size={14} color={theme.colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                }),
              )}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={modePickerOpen}
        onOpenChange={setModePickerOpen}
        title={t("bots.composerModeModalTitle")}
        icon={<Icon name="SlidersHorizontal" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View style={styles.threadActionList}>
            {activeThreadModeDrift.drifted && activeThread ? (
              <Pressable
                accessibilityRole="button"
                disabled={threadBusy}
                onPress={() => {
                  setModePickerOpen(false);
                  void handleSyncActiveThreadMode();
                }}
                style={[
                  styles.threadActionRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.accent,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
                  {t("bots.threadModeDriftSync")} ({activePolicyLabel})
                </Text>
              </Pressable>
            ) : null}
            {(
              [
                { id: "confirm", label: t("bots.writePolicyConfirm") },
                { id: "safe-auto", label: t("bots.writePolicySafeAuto") },
                { id: "auto", label: t("bots.writePolicyAuto") },
              ] as const
            ).map((option) => {
              const selected = bot.guardrails.writePolicy === option.id;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="button"
                  disabled={threadBusy}
                  onPress={() => void handleSelectComposerWritePolicy(option.id)}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: selected ? "600" : "400",
                    }}
                  >
                    {option.label}
                  </Text>
                  {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
                </Pressable>
              );
            })}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={attachModalOpen}
        onOpenChange={setAttachModalOpen}
        title={t("bots.composerModalTitle")}
        icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content scrollable={false}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginBottom: 8 }}>
            {t("bots.composerModalHint")}
          </Text>
          <View
            style={[
              styles.attachSearchBox,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              testID="bot-composer-attach-search"
              value={attachSearch}
              onChangeText={setAttachSearch}
              placeholder={t("bots.composerAttachSearchPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.attachSearchInput, { color: theme.colors.foreground }]}
            />
          </View>
          {loadingAttachableBots && attachableBots.length === 0 ? (
            <Text
              style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 12 }}
            >
              {t("bots.loadingBots")}
            </Text>
          ) : null}
          {!loadingAttachableBots && attachableBots.length === 0 ? (
            <Text
              style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 12 }}
            >
              {t("bots.agentPanelEmptyAvailable")}
            </Text>
          ) : null}
          {!loadingAttachableBots &&
          attachableBots.length > 0 &&
          filteredAttachableBots.length === 0 ? (
            <Text
              style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 12 }}
            >
              {t("bots.composerAttachNoMatches")}
            </Text>
          ) : null}
          <ScrollView
            style={styles.attachListScroll}
            contentContainerStyle={styles.threadActionList}
          >
            {filteredAttachableBots.map((item) => {
              const selected = pendingAttachedBots.some((entry) => entry.botId === item.bot.id);
              const handleLabel = item.bot.shortName || item.bot.name;
              return (
                <Pressable
                  key={item.bot.id}
                  testID={`bot-composer-attach-option-${item.bot.id}`}
                  accessibilityRole="button"
                  onPress={() => handleTogglePendingAttachBot(item)}
                  style={[
                    styles.threadActionRow,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <BotAvatar
                    avatar={item.bot.avatar}
                    avatarDataUri={item.avatarDataUri}
                    size={24}
                    status={item.status}
                    scope={item.bot.scope}
                    hostId={item.hostId}
                    showBadges={false}
                    theme={theme}
                  />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 13,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {item.bot.name} (@{handleLabel})
                    </Text>
                    {item.bot.description ? (
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                      >
                        {item.bot.description}
                      </Text>
                    ) : null}
                  </View>
                  {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </Modal.Content>
      </Modal>

      <BotEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        theme={theme}
        actorMemberId={effectiveActorMemberId}
        defaultHostId={targetHostId}
        editingSummary={summary}
        onSaved={() => {
          void loadData();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  emptyScreen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
  },
  identityPickerBlock: {
    alignItems: "center",
    gap: 8,
    marginTop: 6,
  },
  identityPickerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 8,
  },
  identityChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  headerBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  headerBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  headerTopRowCompact: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minWidth: 180,
  },
  headerLeftCompact: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  headerMeta: {
    gap: 3,
    maxWidth: 260,
    flexShrink: 1,
  },
  headerMetaCompact: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  headerCompactActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  headerName: {
    fontSize: 15,
    fontWeight: "600",
  },
  headerSub: {
    fontSize: 11,
  },
  modelBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    maxWidth: "100%",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  modelBadgeText: {
    fontSize: 10,
    flexShrink: 1,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  headerRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  mobileThreadsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  threadPickerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: 260,
    minWidth: 0,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  threadPickerBtnCompact: {
    flex: 1,
    maxWidth: "100%",
    minHeight: 36,
    paddingVertical: 7,
  },
  mobileThreadPinnedActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  threadStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  headerBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  headerBtnCompact: {
    minWidth: 32,
    minHeight: 32,
    paddingHorizontal: 9,
    paddingVertical: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileTabsRow: {
    flexGrow: 0,
    borderBottomWidth: 1,
  },
  mobileTabsContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 24,
    gap: 6,
  },
  mobileTabBtn: {
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 40,
    paddingVertical: 10,
  },
  bodyFlex: {
    flex: 1,
    minHeight: 0,
  },
  desktopSplit: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
    position: "relative",
  },
  desktopLeft: {
    flex: 1,
    minWidth: 0,
  },
  desktopRight: {
    width: 340,
    borderLeftWidth: 1,
    minHeight: 0,
  },
  inspectorOverlayLayer: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
  },
  inspectorBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0, 0, 0, 0.25)",
  },
  desktopRightOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 340,
    maxWidth: "90%",
    zIndex: 21,
  },
  inspectorHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: 1,
    paddingRight: 6,
  },
  inspectorCloseBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: 4,
  },
  inspectorTabBar: {
    flex: 1,
    minWidth: 0,
  },
  inspectorTabBarContent: {
    flexDirection: "row",
    alignItems: "center",
    padding: 6,
    gap: 6,
  },
  inspectorTabBtn: {
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 7,
    borderWidth: 1,
  },
  chatPane: {
    flex: 1,
    minHeight: 0,
  },
  teamBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  chatBody: {
    flex: 1,
    minHeight: 0,
  },
  chatFallback: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
  },
  composerControlsBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderTopWidth: 1,
  },
  composerChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "100%",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  composerChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  attachedPillsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderTopWidth: 1,
  },
  attachedPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  attachedPillRemove: {
    padding: 2,
  },
  attachSearchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: 8,
  },
  attachSearchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
  },
  attachListScroll: {
    maxHeight: 280,
  },
  composerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 10,
    borderTopWidth: 1,
  },
  composerInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  sendBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modalInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 10,
  },
  archivedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  smallPillBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  compactPillBtn: {
    minHeight: 28,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  threadActionList: {
    gap: 8,
  },
  threadActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  archivedList: {
    gap: 8,
  },
  archivedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  archivedRowMeta: {
    flex: 1,
    gap: 2,
  },
  archivedRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
});
