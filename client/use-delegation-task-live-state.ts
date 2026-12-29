import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPaseoClient } from "@getpaseo/plugin/client";
import type {
  TeamCollabBotsTaskGetInput,
  TeamCollabBotsTaskGetOutput,
} from "../shared/bot-contracts.js";
import type { BotDelegationRecord } from "../shared/bots.js";
import type { BotTaskChangeEvent, BotTaskDetail } from "../shared/bot-tasks.js";
import {
  buildDelegationCardViewModel,
  type DelegationCardTimelineData,
  type DelegationCardViewModel,
} from "../shared/delegation-card-model.js";
import {
  buildTriagePermissionSummary,
  type PermissionRequestLike,
  type TriagePermissionSummary,
} from "../shared/permission-view.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { isWebDocumentHidden, subscribeWebVisibilityChange } from "./web.js";

export const DELEGATION_ELAPSED_TICK_MS = 30_000;
export const DELEGATION_EVENT_REFETCH_DEBOUNCE_MS = 400;

export type DelegationTaskEventListener = (event: BotTaskChangeEvent) => void;
export type DelegationTaskEventSubscriber = (listener: DelegationTaskEventListener) => () => void;
export type DelegationTaskGetFn = (
  input: TeamCollabBotsTaskGetInput,
) => Promise<TeamCollabBotsTaskGetOutput>;

export interface LiveAgentPermissionInfo {
  permission: TriagePermissionSummary | null;
  lastUserMessageAt: string | null;
  activeTurnId: string | null;
}

export interface UseDelegationTaskLiveStateOptions {
  hostId: string;
  payload: DelegationCardTimelineData;
  actorMemberId: string | null;
  delegationOverride: BotDelegationRecord | null;
  getBotTask?: DelegationTaskGetFn;
  subscribeTaskEvents?: DelegationTaskEventSubscriber;
  onTaskDetailFetched?: (detail: BotTaskDetail) => void;
  initialTaskDetail: BotTaskDetail | null;
  initialFetchError: boolean;
  initialTaskMissing: boolean;
  initialPermission: TriagePermissionSummary | null;
  nowMsOverride?: number;
}

export interface UseDelegationTaskLiveStateResult {
  viewModel: DelegationCardViewModel;
  detail: BotTaskDetail | null;
  liveInfo: LiveAgentPermissionInfo;
  nowMs: number;
  clearLivePermission: () => void;
  refreshPermission: () => void;
  fetchTaskDetail: (opts?: { ignoreHidden?: boolean }) => Promise<void>;
}

export function useDelegationTaskLiveState(
  options: UseDelegationTaskLiveStateOptions,
): UseDelegationTaskLiveStateResult {
  const {
    hostId,
    payload,
    actorMemberId,
    delegationOverride,
    getBotTask,
    subscribeTaskEvents,
    onTaskDetailFetched,
    initialTaskDetail,
    initialFetchError,
    initialTaskMissing,
    initialPermission,
    nowMsOverride,
  } = options;

  const [detail, setDetail] = useState<BotTaskDetail | null>(initialTaskDetail);
  const [fetchError, setFetchError] = useState(initialFetchError);
  const [taskMissing, setTaskMissing] = useState(initialTaskMissing);
  const [nowMs, setNowMs] = useState<number>(() => nowMsOverride ?? Date.now());
  const [permissionRefreshNonce, setPermissionRefreshNonce] = useState(0);
  const [liveInfo, setLiveInfo] = useState<LiveAgentPermissionInfo>({
    permission: initialPermission,
    lastUserMessageAt: null,
    activeTurnId: null,
  });

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingApprovalRef = useRef(false);
  const hydratedTaskIdRef = useRef<string | null>(null);
  const getBotTaskRef = useRef<DelegationTaskGetFn | undefined>(getBotTask);
  const subscribeTaskEventsRef = useRef<DelegationTaskEventSubscriber | undefined>(
    subscribeTaskEvents,
  );
  const onTaskDetailFetchedRef = useRef<((d: BotTaskDetail) => void) | undefined>(
    onTaskDetailFetched,
  );
  getBotTaskRef.current = getBotTask;
  subscribeTaskEventsRef.current = subscribeTaskEvents;
  onTaskDetailFetchedRef.current = onTaskDetailFetched;

  const hasInitialState = Boolean(initialTaskDetail || initialFetchError || initialTaskMissing);
  const hasSubscribeTaskEvents = Boolean(subscribeTaskEvents);

  const viewModel = useMemo(
    () =>
      buildDelegationCardViewModel(payload, detail, {
        nowMs: nowMsOverride ?? nowMs,
        fetchError,
        taskMissing,
        hasLivePendingPermission: Boolean(liveInfo.permission),
        delegationOverride,
      }),
    [
      delegationOverride,
      detail,
      fetchError,
      liveInfo.permission,
      nowMs,
      nowMsOverride,
      payload,
      taskMissing,
    ],
  );

  waitingApprovalRef.current = viewModel.status === "waiting_approval";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // Local 30s elapsed/activity tick (no RPC). Stops automatically when terminal or unmounted.
  useEffect(() => {
    if (viewModel.isTerminal || typeof nowMsOverride === "number") {
      return;
    }
    const timer = setInterval(() => {
      if (!mountedRef.current) return;
      setNowMs(Date.now());
    }, DELEGATION_ELAPSED_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [nowMsOverride, viewModel.isTerminal]);

  const taskId = payload.taskId;

  const fetchTaskDetail = useCallback(
    async (opts?: { ignoreHidden?: boolean }) => {
      if (!taskId || (!opts?.ignoreHidden && isWebDocumentHidden())) {
        return;
      }
      const fetcher = getBotTaskRef.current ?? getTeamCollabHostEntry(hostId)?.getBotTask;
      if (!fetcher) {
        return;
      }
      const seq = ++fetchSeqRef.current;
      try {
        const res = await fetcher({
          actorMemberId: actorMemberId ?? undefined,
          taskId,
        });
        if (!mountedRef.current || fetchSeqRef.current !== seq) {
          return;
        }
        if (res.found && res.detail) {
          setDetail(res.detail);
          setFetchError(false);
          setTaskMissing(false);
          onTaskDetailFetchedRef.current?.(res.detail);
        } else {
          setTaskMissing(true);
          setFetchError(false);
        }
      } catch {
        if (!mountedRef.current || fetchSeqRef.current !== seq) {
          return;
        }
        setFetchError(true);
      }
    },
    [actorMemberId, hostId, taskId],
  );

  // Real-time task event subscription with 400ms debounce, visibility gating, and terminal unsubscribe.
  // Keep callback refs outside deps so parent inline arrow re-renders never re-hydrate or resubscribe.
  useEffect(() => {
    if (!taskId || viewModel.isTerminal) {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const clearDebounce = () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };

    const scheduleRefetch = () => {
      if (cancelled || isWebDocumentHidden()) {
        return;
      }
      clearDebounce();
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (!cancelled && !isWebDocumentHidden()) {
          void fetchTaskDetail();
        }
      }, DELEGATION_EVENT_REFETCH_DEBOUNCE_MS);
    };

    // Initial hydration runs once per taskId (unless caller explicitly injected preview state).
    if (!hasInitialState && hydratedTaskIdRef.current !== taskId) {
      hydratedTaskIdRef.current = taskId;
      void fetchTaskDetail();
    }

    const subscriber = subscribeTaskEventsRef.current;
    const unsubscribeEvents = subscriber
      ? subscriber((event) => {
          if (cancelled || !event.taskId || event.taskId !== taskId) {
            return;
          }
          scheduleRefetch();
        })
      : undefined;

    const unsubscribeVisibility = subscribeWebVisibilityChange(() => {
      if (cancelled) {
        return;
      }
      clearDebounce();
      void fetchTaskDetail();
      if (waitingApprovalRef.current) {
        setPermissionRefreshNonce((n) => n + 1);
      }
    });

    return () => {
      cancelled = true;
      clearDebounce();
      unsubscribeEvents?.();
      unsubscribeVisibility();
    };
  }, [fetchTaskDetail, hasInitialState, hasSubscribeTaskEvents, taskId, viewModel.isTerminal]);

  // Fetch live pending permission request when waiting for approval and no permission was injected.
  useEffect(() => {
    if (
      initialPermission ||
      viewModel.status !== "waiting_approval" ||
      !viewModel.targetAgentId ||
      isWebDocumentHidden()
    ) {
      return;
    }
    let cancelled = false;
    try {
      const handle = getPaseoClient(hostId)?.agents?.ref?.(viewModel.targetAgentId);
      if (!handle) {
        return;
      }
      void handle
        .refresh()
        .then((res) => {
          if (cancelled || !res?.agent) return;
          const pending =
            (res.agent as { pendingPermissions?: readonly PermissionRequestLike[] })
              .pendingPermissions ?? [];
          const first = pending[0] ?? null;
          const activeTurn = (
            res.agent as { activeTurn?: { id?: string | null; turnId?: string | null } | null }
          ).activeTurn;
          setLiveInfo({
            permission: first ? buildTriagePermissionSummary(first) : null,
            lastUserMessageAt:
              (res.agent as { lastUserMessageAt?: string | null }).lastUserMessageAt ?? null,
            activeTurnId: activeTurn?.turnId ?? activeTurn?.id ?? null,
          });
        })
        .catch(() => {});
    } catch {
      // Live client unavailable (e.g., preview sandbox); fall back to jump-to-thread affordance.
    }
    return () => {
      cancelled = true;
    };
  }, [
    hostId,
    initialPermission,
    permissionRefreshNonce,
    viewModel.status,
    viewModel.targetAgentId,
  ]);

  const clearLivePermission = useCallback(() => {
    setLiveInfo((prev) => ({ ...prev, permission: null }));
  }, []);

  const refreshPermission = useCallback(() => {
    setPermissionRefreshNonce((n) => n + 1);
  }, []);

  return {
    viewModel,
    detail,
    liveInfo,
    nowMs,
    clearLivePermission,
    refreshPermission,
    fetchTaskDetail,
  };
}
