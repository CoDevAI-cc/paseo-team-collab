import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DEFAULT_PLUGIN_WEB_BASE_URL,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_BOTS_OFFICE_SETTINGS,
  DEFAULT_TEAM_BOTS_SETTINGS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  formatTeamWorkspaceLabel,
  MEMBER_ID_PATTERN,
  normalizeTeamSlug,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_SLUG_PATTERN,
  teamBotsSettings,
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabModelPricingLookupRpc,
  teamCollabModelPricingRefreshRpc,
  teamCollabNotificationFilterGetRpc,
  teamCollabNotificationFilterSetRpc,
  teamCollabRosterStatusRpc,
  teamCollabSettings,
  teamCollabSyncHostAccountsRpc,
  validatePluginWebBaseUrl,
  type ClientNotificationFilter,
  type ClientNotificationFilterEvents,
  type DetectedServerHint,
  type DiscoveredHostAccount,
  type ModelPriceOverride,
  type GitProviderKind,
  type HostModelRoutingSettings,
  type HostNamingSettings,
  type HostSoundAlertSettings,
  type LanguageOverride,
  type MemberCredentialsInput,
  type MemberCredentialStatus,
  type PlatformCredentialInput,
  type RosterMemberStatus,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarRowHeight,
  type SidebarTextSize,
  type TeamBotsSettings,
  type TeamCollabPolicies,
  type TeamCollabSettings,
  type TeamMetadataEntry,
} from "../shared/contracts.js";
import {
  isDarkSurface,
  hashIdentityColor,
  resolveIdentityForeground,
} from "../shared/identity-palette.js";
import { CUSTOM_FIELD_TO_FIELD_PLACEMENT } from "../shared/faceted-filters.js";
import { validateTopologyPaseoUrl } from "../shared/hub-topology-schema.js";
import { notifyTeamBotsChanged, useTeamCollabHosts } from "./host-registry.js";
import { pickReadableForeground } from "./appearance.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ModelRoutingSettingsSection } from "./model-routing-settings-section.js";
import { NamingSettingsSection } from "./naming-settings-section.js";
import { ResponsiveSettingsRow, ResponsiveSettingsSelect } from "./settings-layout-primitives.js";
import { setHostNotificationFilterCache, setHostSoundAlertSettingsCache } from "./sound-engine.js";
import { SoundSettingsSection } from "./sound-settings-section.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { getDeviceReaderId, useDefaultMemberId, useSidebarPreferences } from "./web.js";
import { notifyRosterUpdated, useRosterRefreshVersion } from "./workspace-store.js";

const NONE_DEVICE_MEMBER = "__none__" as const;
const PRESET_RETENTION_DAYS: readonly number[] = [30, 90, 180, 365];
const GIT_PROVIDER_ROWS: readonly (readonly [GitProviderKind, GitProviderKind])[] = [
  ["gitea", "gitlab"],
  ["github", "generic"],
];
const PROVIDER_ADD_ORDER: readonly GitProviderKind[] = ["gitea", "github", "gitlab", "generic"];
const PRESET_TEAM_SLUGS: readonly string[] = ["fe", "be", "qa", "pm", "ops"] as const;
const MAX_HOST_ADMIN_MEMBERS = 64;

function extractHubGroupDraftMap(
  teamMetadata: TeamCollabSettings["teamMetadata"] | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  Object.entries(teamMetadata ?? {}).forEach(([slug, entry]) => {
    if (entry?.hubGroupId !== undefined) {
      map[slug] = String(entry.hubGroupId);
    }
  });
  return map;
}

type OptionalErrorText = string | null;
type OptionalSyncKey = string | null;

interface PlatformCredentialDraft {
  localKey: string;
  id?: string;
  provider: GitProviderKind;
  serverUrl: string;
  username: string;
  token: string;
  sshKeyPath: string;
  clearToken: boolean;
  clearSshKey: boolean;
  hasStoredToken: boolean;
  storedTokenPreview: string | null;
  hasStoredSshKey: boolean;
  storedSshKeyPreview: string | null;
  useDiscoveredLogin: string | null;
  discoveredChipKey: string | null;
  discoveredTokenPreview: string | null;
}

interface MemberFormState {
  id: string;
  name: string;
  email: string;
  hubUserId: string;
  teams: string[];
  teamInput: string;
  enabled: boolean;
  platformCredentials: PlatformCredentialDraft[];
}

const EMPTY_MEMBER_FORM: MemberFormState = {
  id: "",
  name: "",
  email: "",
  hubUserId: "",
  teams: [],
  teamInput: "",
  enabled: true,
  platformCredentials: [],
};

let nextDraftKeySeq = 1;
function allocateDraftKey(): string {
  const key = `draft-${nextDraftKeySeq}`;
  nextDraftKeySeq += 1;
  return key;
}

interface BadgeDescriptor {
  key: string;
  icon?: string;
  label: string;
  tone: StatusTone;
  mono: boolean;
}

function formatHostDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//, "").replace(/\/+$/, "") || null;
  }
}

function formatAccountChipLabel(acc: DiscoveredHostAccount): string {
  const host = formatHostDomain(acc.giteaUrl);
  const primary = acc.giteaUsername || acc.loginName || acc.suggestedId;
  if (host && !primary.includes(host)) {
    return `${primary} · ${host}`;
  }
  return acc.loginName || primary;
}

function getProviderBadgeName(provider: GitProviderKind): string {
  switch (provider) {
    case "gitea":
      return "Gitea";
    case "gitlab":
      return "GitLab";
    case "github":
      return "GitHub";
    case "generic":
    default:
      return "HTTPS";
  }
}

function normalizeSshKeyPathForMatch(rawPath: string | null | undefined): string {
  if (!rawPath) return "";
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  const sshMarkerIdx = trimmed.indexOf("/.ssh/");
  if (sshMarkerIdx >= 0) {
    return `~${trimmed.slice(sshMarkerIdx)}`;
  }
  return trimmed;
}

function normalizeServerUrlForCompare(
  provider: GitProviderKind,
  rawUrl: string | null | undefined,
): string {
  const trimmed = (rawUrl ?? "").trim().replace(/\/+$/, "").toLowerCase();
  if (trimmed) {
    return trimmed;
  }
  if (provider === "github") {
    return "https://github.com";
  }
  if (provider === "gitlab") {
    return "https://gitlab.com";
  }
  return "";
}

export type TeamCollabSettingsScreenProps = PluginSurfaceProps & {
  onOpenUsage(): void;
  defaultExpandRouting?: boolean;
};

export const TeamCollabSettingsScreen = memo(function TeamCollabSettingsScreen({
  theme,
  layout,
  host,
  onOpenUsage,
  defaultExpandRouting = false,
}: TeamCollabSettingsScreenProps) {
  const { t, hostLocale } = useTeamCollabTranslation();
  const toast = useToast();

  const getDiscoveredSourceLabel = useCallback(
    (source: DiscoveredHostAccount["source"]): string => {
      switch (source) {
        case "gt":
          return t("settings.discoveredSourceGt");
        case "tea":
          return t("settings.discoveredSourceTea");
        case "gh":
          return t("settings.discoveredSourceGh");
        case "glab":
          return t("settings.discoveredSourceGlab");
        case "git-global":
        default:
          return t("settings.discoveredSourceGit");
      }
    },
    [t],
  );

  const getProviderChoiceLabel = useCallback(
    (provider: GitProviderKind): string => {
      switch (provider) {
        case "gitea":
          return t("settings.providerGitea");
        case "gitlab":
          return t("settings.providerGitlab");
        case "github":
          return t("settings.providerGithub");
        case "generic":
        default:
          return t("settings.providerGeneric");
      }
    },
    [t],
  );

  const getServerUrlPlaceholder = useCallback(
    (provider: GitProviderKind): string => {
      switch (provider) {
        case "gitlab":
          return t("settings.serverUrlPlaceholderGitlab");
        case "generic":
          return t("settings.serverUrlPlaceholderGeneric");
        case "gitea":
        case "github":
        default:
          return t("settings.serverUrlPlaceholderGitea");
      }
    },
    [t],
  );

  const formatTokenBadgeLabel = useCallback(
    (provider: GitProviderKind, preview: string | null): string => {
      const providerName = getProviderBadgeName(provider);
      if (preview) {
        return t("settings.badgeTokenWithPreview", {
          provider: providerName,
          preview,
        });
      }
      return t("settings.badgeTokenReady", {
        provider: providerName,
      });
    },
    [t],
  );

  const buildMemberCredentialBadges = useCallback(
    (
      credentials: MemberCredentialStatus,
      memberProvider: GitProviderKind | undefined,
    ): BadgeDescriptor[] => {
      const badges: BadgeDescriptor[] = [];

      if (credentials.platformCredentials && credentials.platformCredentials.length > 0) {
        for (const entry of credentials.platformCredentials) {
          const providerName = getProviderBadgeName(entry.provider);
          const host = entry.provider === "github" ? null : formatHostDomain(entry.serverUrl);
          const parts: string[] = [providerName];
          if (entry.username) {
            parts.push(entry.username);
          }
          if (host && host !== entry.username) {
            parts.push(host);
          }
          const prefix = parts.join(" · ");
          if (entry.hasToken) {
            badges.push({
              key: `cred-token-${entry.id}`,
              icon: "KeyRound",
              label: entry.tokenPreview ? `${prefix} · ${entry.tokenPreview}` : `${prefix} ✓`,
              tone: "success",
              mono: true,
            });
          }
          if (entry.hasSshKey) {
            badges.push({
              key: `cred-ssh-${entry.id}`,
              icon: "KeyRound",
              label: entry.sshKeyPathPreview
                ? `${prefix} · ${entry.sshKeyPathPreview}`
                : t("settings.badgeSshReady"),
              tone: "success",
              mono: true,
            });
          }
        }
        if (badges.length > 0) {
          return badges;
        }
      }

      if (credentials.hasGiteaToken && credentials.hasGithubToken) {
        let primaryProvider: GitProviderKind = "gitea";
        if (credentials.gitProvider === "gitlab" || credentials.gitProvider === "generic") {
          primaryProvider = credentials.gitProvider;
        }
        badges.push({
          key: "token-primary",
          icon: "KeyRound",
          label: formatTokenBadgeLabel(primaryProvider, credentials.giteaTokenPreview),
          tone: "success",
          mono: true,
        });
        badges.push({
          key: "token-github",
          icon: "KeyRound",
          label: formatTokenBadgeLabel("github", credentials.githubTokenPreview),
          tone: "success",
          mono: true,
        });
      } else if (
        credentials.hasHttpToken ||
        credentials.hasGiteaToken ||
        credentials.hasGithubToken
      ) {
        let effectiveProvider: GitProviderKind =
          credentials.gitProvider ?? memberProvider ?? "gitea";
        if (credentials.hasGithubToken && !credentials.hasGiteaToken) {
          effectiveProvider = "github";
        }
        const preview =
          credentials.httpTokenPreview ??
          credentials.giteaTokenPreview ??
          credentials.githubTokenPreview;
        badges.push({
          key: "token-http",
          icon: "KeyRound",
          label: formatTokenBadgeLabel(effectiveProvider, preview),
          tone: "success",
          mono: true,
        });
      }

      if (credentials.hasSshKey) {
        const sshLabel = credentials.sshKeyPathPreview
          ? t("settings.badgeSshWithPreview", { preview: credentials.sshKeyPathPreview })
          : t("settings.badgeSshReady");
        badges.push({
          key: "ssh-key",
          icon: "KeyRound",
          label: sshLabel,
          tone: "success",
          mono: true,
        });
      }

      if (badges.length === 0) {
        badges.push({
          key: "author-only",
          icon: "UserCheck",
          label: t("settings.badgeAuthorOnly"),
          tone: "neutral",
          mono: false,
        });
      }

      return badges;
    },
    [formatTokenBadgeLabel, t],
  );

  const buildDiscoveredAccountCredentialBadges = useCallback(
    (acc: DiscoveredHostAccount): BadgeDescriptor[] => {
      const badges: BadgeDescriptor[] = [];
      if (acc.giteaUrl) {
        badges.push({
          key: "url",
          label: acc.giteaUrl,
          tone: "neutral",
          mono: true,
        });
      }
      if (acc.hasToken) {
        badges.push({
          key: "token",
          icon: "KeyRound",
          label: formatTokenBadgeLabel(acc.gitProvider ?? "gitea", acc.tokenPreview),
          tone: "success",
          mono: true,
        });
      }
      if (acc.hasSshKey) {
        const sshLabel = acc.sshKeyPathPreview
          ? t("settings.badgeSshWithPreview", { preview: acc.sshKeyPathPreview })
          : t("settings.badgeSshReady");
        badges.push({
          key: "ssh",
          icon: "KeyRound",
          label: sshLabel,
          tone: "success",
          mono: true,
        });
      }
      if (!acc.hasToken && !acc.hasSshKey) {
        badges.push({
          key: "author-only",
          icon: "UserCheck",
          label: t("settings.badgeAuthorOnly"),
          tone: "neutral",
          mono: false,
        });
      }
      return badges;
    },
    [formatTokenBadgeLabel, t],
  );

  const buildMemberPlatformMetaBadges = useCallback(
    (member: RosterMemberStatus): BadgeDescriptor[] => {
      if (
        member.credentials.platformCredentials &&
        member.credentials.platformCredentials.length > 0
      ) {
        return [];
      }
      const badges: BadgeDescriptor[] = [];
      const provider: GitProviderKind =
        member.gitProvider ?? member.credentials.gitProvider ?? "gitea";

      const serverUrl = member.credentials.httpServerUrl ?? member.credentials.giteaUrl ?? null;
      if (serverUrl && provider !== "github" && serverUrl !== "https://github.com") {
        badges.push({
          key: "server-url",
          label: serverUrl,
          tone: "neutral",
          mono: true,
        });
      }

      const hasDistinctDualUsernames = Boolean(
        member.giteaUsername &&
        member.githubUsername &&
        member.giteaUsername !== member.githubUsername,
      );
      if (hasDistinctDualUsernames && member.giteaUsername && member.githubUsername) {
        badges.push({
          key: "user-gitea",
          label: t("settings.accountGitea", { username: member.giteaUsername }),
          tone: "neutral",
          mono: false,
        });
        badges.push({
          key: "user-github",
          label: t("settings.accountGithub", { username: member.githubUsername }),
          tone: "neutral",
          mono: false,
        });
        return badges;
      }

      const username = member.gitUsername ?? member.giteaUsername ?? member.githubUsername ?? null;
      if (username) {
        let accountLabel = t("settings.accountGitea", { username });
        if (provider === "gitlab") {
          accountLabel = t("settings.accountGitlab", { username });
        } else if (provider === "github") {
          accountLabel = t("settings.accountGithub", { username });
        } else if (provider === "generic") {
          accountLabel = t("settings.accountGeneric", { username });
        }
        badges.push({
          key: "user-primary",
          label: accountLabel,
          tone: "neutral",
          mono: false,
        });
      }

      return badges;
    },
    [t],
  );

  const settings = useSettings(teamCollabSettings);
  const botsSettings = useSettings(teamBotsSettings);
  const [pendingOfficeSaveFailureTick, setPendingOfficeSaveFailureTick] = useState(0);
  const consumedOfficeSaveFailureTickRef = useRef(0);
  const queryRoster = useRpc(teamCollabRosterStatusRpc);
  const syncHostAccounts = useRpc(teamCollabSyncHostAccountsRpc);
  const lookupModelPricing = useRpc(teamCollabModelPricingLookupRpc);
  const refreshModelPricing = useRpc(teamCollabModelPricingRefreshRpc);
  const upsertMember = useRpc(teamCollabMemberUpsertRpc);
  const removeMember = useRpc(teamCollabMemberRemoveRpc);
  const getNotificationFilter = useRpc(teamCollabNotificationFilterGetRpc);
  const setNotificationFilter = useRpc(teamCollabNotificationFilterSetRpc);
  const connectedHosts = useTeamCollabHosts();

  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs, updateSidebarPrefs] = useSidebarPreferences();
  const rosterRefreshVersion = useRosterRefreshVersion();

  const [notifyFilterLoading, setNotifyFilterLoading] = useState(true);
  const [notifyFilterLoadError, setNotifyFilterLoadError] = useState<string | null>(null);
  const [notifyFilterRefreshVersion, setNotifyFilterRefreshVersion] = useState(0);
  const [notifyFilterSupported, setNotifyFilterSupported] = useState(false);
  const [notifyFilter, setNotifyFilter] = useState<ClientNotificationFilter>(
    DEFAULT_CLIENT_NOTIFICATION_FILTER,
  );
  const [rememberedNotifyOwnerIds, setRememberedNotifyOwnerIds] = useState<string[]>([]);
  const [savingNotifyFilter, setSavingNotifyFilter] = useState(false);
  const [syncingNotifyHosts, setSyncingNotifyHosts] = useState(false);

  const [members, setMembers] = useState<RosterMemberStatus[]>([]);
  const [discoveredAccounts, setDiscoveredAccounts] = useState<DiscoveredHostAccount[]>([]);
  const [unboundPanelOpen, setUnboundPanelOpen] = useState(false);
  const [selectedBindMemberId, setSelectedBindMemberId] = useState<string | null>(null);
  const [discoveredSshKeys, setDiscoveredSshKeys] = useState<string[]>([]);
  const [detectedServerHint, setDetectedServerHint] = useState<DetectedServerHint | null>(null);
  const [topologySyncDefaultEnabled, setTopologySyncDefaultEnabled] = useState(false);
  const [syncingHostKey, setSyncingHostKey] = useState<OptionalSyncKey>(null);
  const [rpcPolicies, setRpcPolicies] = useState<TeamCollabPolicies>({
    enforceWorktreeOnCreate: DEFAULT_TEAM_COLLAB_SETTINGS.enforceWorktreeOnCreate,
    blockUnclaimedGitCommitPush: DEFAULT_TEAM_COLLAB_SETTINGS.blockUnclaimedGitCommitPush,
    allowSharedLocalCheckoutCommit: DEFAULT_TEAM_COLLAB_SETTINGS.allowSharedLocalCheckoutCommit,
    retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
    auditRetentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.auditRetentionDays,
    dailyMemberBudgetUsd: DEFAULT_TEAM_COLLAB_SETTINGS.dailyMemberBudgetUsd,
    dailyWorkspaceBudgetUsd: DEFAULT_TEAM_COLLAB_SETTINGS.dailyWorkspaceBudgetUsd,
    botThreadTaskAutoArchiveHours: DEFAULT_TEAM_COLLAB_SETTINGS.botThreadTaskAutoArchiveHours,
    hostAdminMemberIds: [],
  });
  const [hostAdminDraft, setHostAdminDraft] = useState("");
  const [hostAdminError, setHostAdminError] = useState<OptionalErrorText>(null);
  const [hubGroupDrafts, setHubGroupDrafts] = useState<Record<string, string>>({});
  const [hubGroupErrors, setHubGroupErrors] = useState<Record<string, string | null>>({});
  const [memberBudgetDraft, setMemberBudgetDraft] = useState<string>("");
  const [workspaceBudgetDraft, setWorkspaceBudgetDraft] = useState<string>("");
  const [memberBudgetError, setMemberBudgetError] = useState<OptionalErrorText>(null);
  const [workspaceBudgetError, setWorkspaceBudgetError] = useState<OptionalErrorText>(null);
  const budgetImeComposingRef = useRef(false);

  const [modelsDevEndpointDraft, setModelsDevEndpointDraft] = useState<string>(
    DEFAULT_TEAM_COLLAB_SETTINGS.modelsDevEndpointUrl,
  );
  const [webBaseUrlDraft, setWebBaseUrlDraft] = useState<string>("");
  const [webBaseUrlError, setWebBaseUrlError] = useState<OptionalErrorText>(null);
  const [topologySyncPaseoUrlDraft, setTopologySyncPaseoUrlDraft] = useState<string>("");
  const [topologySyncPaseoUrlError, setTopologySyncPaseoUrlError] =
    useState<OptionalErrorText>(null);
  const [modelsDevCachedCount, setModelsDevCachedCount] = useState<number | null>(null);
  const [modelsDevRefreshing, setModelsDevRefreshing] = useState(false);
  const [overridePatternDraft, setOverridePatternDraft] = useState("");
  const [overrideInputDraft, setOverrideInputDraft] = useState("");
  const [overrideOutputDraft, setOverrideOutputDraft] = useState("");
  const [overrideCacheDraft, setOverrideCacheDraft] = useState("");
  const [loadingRoster, setLoadingRoster] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<RosterMemberStatus | null>(null);
  const [form, setForm] = useState<MemberFormState>(EMPTY_MEMBER_FORM);
  const [formError, setFormError] = useState<OptionalErrorText>(null);
  const [savingMember, setSavingMember] = useState(false);
  const teamInputImeRef = useRef(false);

  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<RosterMemberStatus | null>(null);
  const [removingMember, setRemovingMember] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void queryRoster({})
      .then((res) => {
        if (cancelled) return;
        setMembers(res.members);
        if (res.policies) {
          setRpcPolicies(res.policies);
        }
        setDiscoveredAccounts(res.discoveredAccounts ?? []);
        setDiscoveredSshKeys(res.discoveredSshKeys ?? []);
        setDetectedServerHint(res.detectedServerHint ?? null);
        setTopologySyncDefaultEnabled(res.topologySyncDefaultEnabled === true);
        setLoadingRoster(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadingRoster(false);
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("settings.toastSaveFailed", { error: msg }));
      });
    return () => {
      cancelled = true;
    };
  }, [queryRoster, rosterRefreshVersion, t, toast]);

  useEffect(() => {
    let cancelled = false;
    setNotifyFilterLoading(true);
    setNotifyFilterLoadError(null);
    void getNotificationFilter({})
      .then((res) => {
        if (cancelled) return;
        setNotifyFilterSupported(Boolean(res?.supported));
        if (res?.filter) {
          setNotifyFilter(res.filter);
          if (res.supported) {
            setHostNotificationFilterCache(host?.id, res.filter);
          }
          if (res.filter.ownerIds.length > 0) {
            setRememberedNotifyOwnerIds(res.filter.ownerIds);
          }
        }
        setNotifyFilterLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setNotifyFilterLoadError(error instanceof Error ? error.message : String(error));
        setNotifyFilterLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getNotificationFilter, host?.id, notifyFilterRefreshVersion]);

  const notifyControlsDisabled = savingNotifyFilter || syncingNotifyHosts;

  const saveNotificationFilter = useCallback(
    async (nextFilter: ClientNotificationFilter) => {
      if (!notifyFilterSupported || savingNotifyFilter || syncingNotifyHosts) {
        return;
      }
      const previous = notifyFilter;
      setNotifyFilter(nextFilter);
      if (nextFilter.ownerIds.length > 0) {
        setRememberedNotifyOwnerIds(nextFilter.ownerIds);
      }
      setSavingNotifyFilter(true);
      try {
        const res = await setNotificationFilter(nextFilter);
        setNotifyFilterSupported(res.supported);
        setNotifyFilter(res.filter);
        setHostNotificationFilterCache(host?.id, res.filter);
        if (res.filter.ownerIds.length > 0) {
          setRememberedNotifyOwnerIds(res.filter.ownerIds);
        }
        toast.show(t("settings.toastNotifySaved"), { variant: "success" });
      } catch (error) {
        setNotifyFilter(previous);
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("settings.toastSaveFailed", { error: msg }));
      } finally {
        setSavingNotifyFilter(false);
      }
    },
    [
      host?.id,
      notifyFilter,
      notifyFilterSupported,
      savingNotifyFilter,
      setNotificationFilter,
      syncingNotifyHosts,
      t,
      toast,
    ],
  );

  const handleNotifyModeChange = useCallback(
    (nextMode: "all" | "selected") => {
      if (nextMode === notifyFilter.mode) {
        return;
      }
      if (nextMode === "all") {
        if (notifyFilter.ownerIds.length > 0) {
          setRememberedNotifyOwnerIds(notifyFilter.ownerIds);
        }
        void saveNotificationFilter({
          ...notifyFilter,
          mode: "all",
        });
        return;
      }

      let nextOwnerIds = notifyFilter.ownerIds;
      if (
        nextOwnerIds.length === 0 &&
        !notifyFilter.includeUnclaimed &&
        !notifyFilter.includeSystemBot
      ) {
        if (rememberedNotifyOwnerIds.length > 0) {
          nextOwnerIds = rememberedNotifyOwnerIds;
        } else if (defaultMemberId) {
          nextOwnerIds = [defaultMemberId];
        }
      }
      void saveNotificationFilter({
        ...notifyFilter,
        mode: "selected",
        ownerIds: nextOwnerIds,
      });
    },
    [defaultMemberId, notifyFilter, rememberedNotifyOwnerIds, saveNotificationFilter],
  );

  const handleToggleNotifyOwner = useCallback(
    (memberId: string) => {
      const currentSet = new Set(notifyFilter.ownerIds);
      if (currentSet.has(memberId)) {
        currentSet.delete(memberId);
      } else {
        currentSet.add(memberId);
      }
      void saveNotificationFilter({
        ...notifyFilter,
        mode: "selected",
        ownerIds: Array.from(currentSet).sort(),
      });
    },
    [notifyFilter, saveNotificationFilter],
  );

  const handleToggleNotifyEvent = useCallback(
    (key: keyof ClientNotificationFilterEvents, enabled: boolean) => {
      void saveNotificationFilter({
        ...notifyFilter,
        events: {
          ...notifyFilter.events,
          [key]: enabled,
        },
      });
    },
    [notifyFilter, saveNotificationFilter],
  );

  const syncableHosts = useMemo(
    () =>
      connectedHosts.filter((hostEntry) =>
        Boolean(hostEntry.hostId && hostEntry.setNotificationFilter),
      ),
    [connectedHosts],
  );

  const syncableSoundHosts = useMemo(
    () =>
      connectedHosts.filter((hostEntry) => Boolean(hostEntry.hostId && hostEntry.syncSoundAlerts)),
    [connectedHosts],
  );

  const syncableNamingHosts = useMemo(
    () =>
      connectedHosts.filter((hostEntry) =>
        Boolean(hostEntry.hostId && hostEntry.syncNamingSettings),
      ),
    [connectedHosts],
  );

  const effectiveNamingSettings: HostNamingSettings = useMemo(() => {
    if (settings.status === "ready" && settings.values.naming) {
      return settings.values.naming;
    }
    return DEFAULT_HOST_NAMING_SETTINGS;
  }, [settings]);

  const effectiveModelRoutingSettings: HostModelRoutingSettings = useMemo(() => {
    if (settings.status === "ready" && settings.values.modelRouting) {
      return settings.values.modelRouting;
    }
    return DEFAULT_HOST_MODEL_ROUTING_SETTINGS;
  }, [settings]);

  const handleSaveHostModelRoutingSettings = useCallback(
    async (nextModelRouting: HostModelRoutingSettings): Promise<boolean> => {
      if (settings.status !== "ready" || settings.saving) {
        return false;
      }
      const nextValues: TeamCollabSettings = {
        ...settings.values,
        modelRouting: nextModelRouting,
      };
      const saved = await settings.save(nextValues, settings.revision);
      if (saved) {
        notifyRosterUpdated();
        toast.show(t("modelRouting.toastSaved"), { variant: "success" });
        return true;
      }
      if (settings.saveError) {
        toast.error(t("modelRouting.toastSaveFailed", { error: settings.saveError }));
      }
      return false;
    },
    [settings, t, toast],
  );

  const handleSaveHostNamingSettings = useCallback(
    async (nextNaming: HostNamingSettings): Promise<boolean> => {
      if (settings.status !== "ready" || settings.saving) {
        return false;
      }
      const nextValues: TeamCollabSettings = {
        ...settings.values,
        naming: nextNaming,
      };
      const saved = await settings.save(nextValues, settings.revision);
      if (saved) {
        notifyRosterUpdated();
        toast.show(t("naming.toastSaved"), { variant: "success" });
        return true;
      }
      if (settings.saveError) {
        toast.error(t("naming.toastSaveFailed", { error: settings.saveError }));
      }
      return false;
    },
    [settings, t, toast],
  );

  const effectiveSoundAlerts: HostSoundAlertSettings = useMemo(() => {
    if (settings.status === "ready" && settings.values.soundAlerts) {
      return settings.values.soundAlerts;
    }
    return {
      ...DEFAULT_HOST_SOUND_ALERT_SETTINGS,
      memberConfigs: {},
      rules: [],
    };
  }, [settings]);

  useEffect(() => {
    if (settings.status === "ready" && settings.values.soundAlerts) {
      setHostSoundAlertSettingsCache(host?.id, settings.values.soundAlerts, settings.revision);
    }
  }, [host?.id, settings]);

  const handleSaveHostSoundSettings = useCallback(
    async (nextSoundAlerts: HostSoundAlertSettings): Promise<boolean> => {
      if (settings.status !== "ready" || settings.saving) {
        return false;
      }
      const nextValues: TeamCollabSettings = {
        ...settings.values,
        soundAlerts: nextSoundAlerts,
      };
      const saved = await settings.save(nextValues, settings.revision);
      if (saved) {
        setHostSoundAlertSettingsCache(host?.id, nextSoundAlerts);
        notifyRosterUpdated();
        toast.show(t("sound.toastHostSaved"), { variant: "success" });
        return true;
      }
      if (settings.saveError) {
        toast.error(t("sound.toastSaveFailed", { error: settings.saveError }));
      }
      return false;
    },
    [host?.id, settings, t, toast],
  );

  const handleSyncNotificationFilterAllHosts = useCallback(async () => {
    if (syncingNotifyHosts || syncableHosts.length <= 1) {
      return;
    }
    setSyncingNotifyHosts(true);
    try {
      const results = await Promise.allSettled(
        syncableHosts.map((host) => host.setNotificationFilter!(notifyFilter)),
      );
      let succeeded = 0;
      for (let i = 0; i < results.length; i += 1) {
        const item = results[i]!;
        const targetHost = syncableHosts[i]!;
        if (item.status === "fulfilled" && item.value.supported) {
          setHostNotificationFilterCache(targetHost.hostId, item.value.filter);
          succeeded += 1;
        }
      }
      if (succeeded === syncableHosts.length) {
        toast.show(t("settings.toastNotifySyncedAll", { count: succeeded }), {
          variant: "success",
        });
      } else {
        toast.show(
          t("settings.toastNotifySyncedPartial", {
            succeeded,
            total: syncableHosts.length,
          }),
          { variant: "info" },
        );
      }
    } finally {
      setSyncingNotifyHosts(false);
    }
  }, [notifyFilter, syncableHosts, syncingNotifyHosts, t, toast]);

  const notifyModeOptions: readonly SegmentedOption<"all" | "selected">[] = useMemo(
    () => [
      { value: "all", label: t("settings.notifyModeAll") },
      { value: "selected", label: t("settings.notifyModeSelected") },
    ],
    [t],
  );

  const notifyMemberChoices = useMemo(() => {
    const byId = new Map<string, string>();
    for (const member of members) {
      if (member.enabled === false && !notifyFilter.ownerIds.includes(member.id)) {
        continue;
      }
      byId.set(member.id, `${member.name} (@${member.id})`);
    }
    for (const selectedId of notifyFilter.ownerIds) {
      if (!byId.has(selectedId)) {
        byId.set(selectedId, `@${selectedId}`);
      }
    }
    return Array.from(byId.entries()).map(([id, label]) => ({ id, label }));
  }, [members, notifyFilter.ownerIds]);

  const showQuickOnlyMeAction = Boolean(
    defaultMemberId &&
    (notifyFilter.ownerIds.length !== 1 ||
      notifyFilter.ownerIds[0] !== defaultMemberId ||
      notifyFilter.includeUnclaimed ||
      notifyFilter.includeSystemBot),
  );

  const notifyFilterPaused =
    notifyFilter.mode === "selected" &&
    notifyFilter.ownerIds.length === 0 &&
    !notifyFilter.includeUnclaimed &&
    !notifyFilter.includeSystemBot;

  const effectivePolicies: TeamCollabPolicies = useMemo(() => {
    if (settings.status === "ready") {
      return {
        enforceWorktreeOnCreate: settings.values.enforceWorktreeOnCreate,
        blockUnclaimedGitCommitPush: settings.values.blockUnclaimedGitCommitPush,
        allowSharedLocalCheckoutCommit: settings.values.allowSharedLocalCheckoutCommit,
        retentionDays: settings.values.retentionDays,
        auditRetentionDays:
          settings.values.auditRetentionDays ?? DEFAULT_TEAM_COLLAB_SETTINGS.auditRetentionDays,
        dailyMemberBudgetUsd: settings.values.dailyMemberBudgetUsd ?? 0,
        dailyWorkspaceBudgetUsd: settings.values.dailyWorkspaceBudgetUsd ?? 0,
        botThreadTaskAutoArchiveHours:
          settings.values.botThreadTaskAutoArchiveHours ??
          DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
        hostAdminMemberIds: settings.values.hostAdminMemberIds ?? [],
      };
    }
    return rpcPolicies;
  }, [rpcPolicies, settings]);

  const settingsStatus = settings.status;
  const settingsHostAdminMemberIds =
    settings.status === "ready" ? settings.values.hostAdminMemberIds : undefined;
  const settingsTeamMetadata =
    settings.status === "ready" ? settings.values.teamMetadata : undefined;

  const effectiveHostAdminMemberIds = useMemo(
    () =>
      settingsStatus === "ready"
        ? (settingsHostAdminMemberIds ?? [])
        : (rpcPolicies?.hostAdminMemberIds ?? []),
    [rpcPolicies?.hostAdminMemberIds, settingsHostAdminMemberIds, settingsStatus],
  );

  const effectiveTeamMetadata = useMemo(
    () => (settingsStatus === "ready" ? (settingsTeamMetadata ?? {}) : {}),
    [settingsStatus, settingsTeamMetadata],
  );
  const prevPersistedHubGroupsRef = useRef<Record<string, string> | null>(null);

  useEffect(() => {
    if (settingsStatus !== "ready") return;
    const prevPersisted = prevPersistedHubGroupsRef.current;
    const nextPersisted = extractHubGroupDraftMap(settingsTeamMetadata);
    if (prevPersisted === null) {
      prevPersistedHubGroupsRef.current = nextPersisted;
      setHubGroupDrafts((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextPersisted);
        if (
          prevKeys.length === nextKeys.length &&
          nextKeys.every((key) => prev[key] === nextPersisted[key])
        ) {
          return prev;
        }
        return nextPersisted;
      });
      setHubGroupErrors((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    const changedSlugs = new Set<string>();
    Array.from(new Set([...Object.keys(prevPersisted), ...Object.keys(nextPersisted)])).forEach(
      (slug) => {
        if ((prevPersisted[slug] ?? "") !== (nextPersisted[slug] ?? "")) {
          changedSlugs.add(slug);
        }
      },
    );

    prevPersistedHubGroupsRef.current = nextPersisted;
    if (changedSlugs.size === 0) {
      return;
    }

    setHubGroupDrafts((prev) => {
      const merged: Record<string, string> = {};
      const allSlugs = new Set([
        ...Object.keys(prev),
        ...Object.keys(nextPersisted),
        ...changedSlugs,
      ]);
      allSlugs.forEach((slug) => {
        const prevPersistedVal = prevPersisted[slug] ?? "";
        const nextPersistedVal = nextPersisted[slug];
        const prevDraftVal = prev[slug];
        const isDirty = prevDraftVal !== undefined && prevDraftVal !== prevPersistedVal;
        if (changedSlugs.has(slug) || !isDirty) {
          if (nextPersistedVal !== undefined) {
            merged[slug] = nextPersistedVal;
          }
        } else if (prevDraftVal !== undefined) {
          merged[slug] = prevDraftVal;
        }
      });
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(merged);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => prev[key] === merged[key])
      ) {
        return prev;
      }
      return merged;
    });

    setHubGroupErrors((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let mutated = false;
      const nextErrors: Record<string, string | null> = {};
      Object.entries(prev).forEach(([slug, err]) => {
        if (changedSlugs.has(slug)) {
          if (err !== null) {
            mutated = true;
          }
        } else {
          nextErrors[slug] = err;
        }
      });
      return mutated ? nextErrors : prev;
    });
  }, [settingsStatus, settingsTeamMetadata]);

  useEffect(() => {
    const memberVal = effectivePolicies.dailyMemberBudgetUsd ?? 0;
    const wsVal = effectivePolicies.dailyWorkspaceBudgetUsd ?? 0;
    setMemberBudgetDraft(memberVal > 0 ? String(memberVal) : "");
    setWorkspaceBudgetDraft(wsVal > 0 ? String(wsVal) : "");
    setMemberBudgetError(null);
    setWorkspaceBudgetError(null);
  }, [effectivePolicies.dailyMemberBudgetUsd, effectivePolicies.dailyWorkspaceBudgetUsd]);

  const persistedEndpointUrl =
    settings.status === "ready" ? settings.values.modelsDevEndpointUrl : "";
  useEffect(() => {
    if (settings.status === "ready") {
      setModelsDevEndpointDraft(
        persistedEndpointUrl || DEFAULT_TEAM_COLLAB_SETTINGS.modelsDevEndpointUrl,
      );
    }
  }, [persistedEndpointUrl, settings.status]);

  const persistedWebBaseUrl = settings.status === "ready" ? (settings.values.webBaseUrl ?? "") : "";
  useEffect(() => {
    if (settings.status === "ready") {
      setWebBaseUrlDraft(persistedWebBaseUrl);
      setWebBaseUrlError(null);
    }
  }, [persistedWebBaseUrl, settings.status]);

  const persistedTopologySyncPaseoUrl =
    settings.status === "ready" ? (settings.values.topologySyncPaseoUrl ?? "") : "";
  useEffect(() => {
    if (settings.status === "ready") {
      setTopologySyncPaseoUrlDraft(persistedTopologySyncPaseoUrl);
      setTopologySyncPaseoUrlError(null);
    }
  }, [persistedTopologySyncPaseoUrl, settings.status]);

  useEffect(() => {
    let cancelled = false;
    void lookupModelPricing({ query: "", limit: 1 })
      .then((res) => {
        if (!cancelled) {
          setModelsDevCachedCount(res.totalModels);
        }
      })
      .catch(() => {
        // Ignore initial status probe failure
      });
    return () => {
      cancelled = true;
    };
  }, [lookupModelPricing]);

  const handleRefreshModelsDev = useCallback(async () => {
    if (modelsDevRefreshing) return;
    setModelsDevRefreshing(true);
    try {
      const res = await refreshModelPricing({});
      setModelsDevCachedCount(res.totalModels);
      if (res.ok) {
        toast.show(t("settings.modelsDevRefreshSuccess", { count: res.totalModels }), {
          variant: "success",
        });
      } else {
        toast.error(
          t("settings.modelsDevRefreshError", {
            error: res.error ?? t("settings.unknownError"),
          }),
        );
      }
    } catch (err) {
      toast.error(
        t("settings.modelsDevRefreshError", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setModelsDevRefreshing(false);
    }
  }, [modelsDevRefreshing, refreshModelPricing, t, toast]);

  useEffect(() => {
    if (
      pendingOfficeSaveFailureTick === 0 ||
      pendingOfficeSaveFailureTick === consumedOfficeSaveFailureTickRef.current ||
      botsSettings?.saving
    ) {
      return;
    }
    consumedOfficeSaveFailureTickRef.current = pendingOfficeSaveFailureTick;
    toast.error(
      t("settings.toastSaveFailed", {
        error: botsSettings?.saveError ?? t("settings.unknownError"),
      }),
    );
  }, [botsSettings?.saveError, botsSettings?.saving, pendingOfficeSaveFailureTick, t, toast]);

  const updateOfficeSharePresence = useCallback(
    async (nextValue: boolean): Promise<boolean> => {
      if (botsSettings.status !== "ready" || botsSettings.saving) {
        return false;
      }
      const baseBotsValues = botsSettings.values ?? DEFAULT_TEAM_BOTS_SETTINGS;
      const nextBotsValues: TeamBotsSettings = {
        ...baseBotsValues,
        bots: Array.isArray(baseBotsValues.bots) ? baseBotsValues.bots : [],
        office: {
          ...(baseBotsValues.office ?? DEFAULT_TEAM_BOTS_OFFICE_SETTINGS),
          sharePresenceSummary: nextValue,
        },
      };
      try {
        const saved = await botsSettings.save(nextBotsValues, botsSettings.revision);
        if (saved) {
          notifyTeamBotsChanged();
          toast.show(t("settings.toastOfficePresenceSaved"), { variant: "success" });
          return true;
        }
        setPendingOfficeSaveFailureTick((n) => n + 1);
        return false;
      } catch (err) {
        toast.error(
          t("settings.toastSaveFailed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return false;
      }
    },
    [botsSettings, t, toast],
  );

  const updatePolicy = useCallback(
    async (patch: Partial<Omit<TeamCollabSettings, "members">>): Promise<boolean> => {
      if (settings.status !== "ready" || settings.saving) {
        return false;
      }
      const nextValues: TeamCollabSettings = {
        ...settings.values,
        ...patch,
      };
      if ("webBaseUrl" in patch && patch.webBaseUrl === undefined) {
        delete nextValues.webBaseUrl;
      }
      const saved = await settings.save(nextValues, settings.revision);
      if (saved) {
        if (nextValues.soundAlerts) {
          setHostSoundAlertSettingsCache(host?.id, nextValues.soundAlerts);
        }
        notifyRosterUpdated();
        toast.show(t("settings.toastPolicySaved"), { variant: "success" });
        return true;
      }
      if (settings.saveError) {
        toast.error(t("settings.toastSaveFailed", { error: settings.saveError }));
      }
      return false;
    },
    [host?.id, settings, t, toast],
  );

  const handleAddPriceOverride = useCallback(async () => {
    if (settings.status !== "ready") return;
    const pattern = overridePatternDraft.trim();
    const inputText = overrideInputDraft.trim();
    const outputText = overrideOutputDraft.trim();
    const cacheText = overrideCacheDraft.trim();
    const inputRate = inputText ? Number(inputText) : Number.NaN;
    const outputRate = outputText ? Number(outputText) : Number.NaN;
    const cacheRate = cacheText ? Number(cacheText) : undefined;
    if (
      !pattern ||
      pattern.length > 128 ||
      !Number.isFinite(inputRate) ||
      inputRate < 0 ||
      inputRate > 10000 ||
      !Number.isFinite(outputRate) ||
      outputRate < 0 ||
      outputRate > 10000 ||
      (cacheRate !== undefined &&
        (!Number.isFinite(cacheRate) || cacheRate < 0 || cacheRate > 10000))
    ) {
      toast.error(t("settings.modelsDevOverrideInvalid"));
      return;
    }
    const nextOverride: ModelPriceOverride = {
      pattern,
      inputPerMillionUsd: inputRate,
      outputPerMillionUsd: outputRate,
      ...(cacheRate !== undefined ? { cacheReadPerMillionUsd: cacheRate } : {}),
    };
    const existing = settings.values.modelsDevPriceOverrides ?? [];
    const filtered = existing.filter(
      (item) => item.pattern.toLowerCase() !== pattern.toLowerCase(),
    );
    const ok = await updatePolicy({ modelsDevPriceOverrides: [...filtered, nextOverride] });
    if (ok) {
      setOverridePatternDraft("");
      setOverrideInputDraft("");
      setOverrideOutputDraft("");
      setOverrideCacheDraft("");
    }
  }, [
    overrideCacheDraft,
    overrideInputDraft,
    overrideOutputDraft,
    overridePatternDraft,
    settings,
    t,
    toast,
    updatePolicy,
  ]);

  const handleRemovePriceOverride = useCallback(
    (patternToRemove: string) => {
      if (settings.status !== "ready") return;
      const existing = settings.values.modelsDevPriceOverrides ?? [];
      void updatePolicy({
        modelsDevPriceOverrides: existing.filter((item) => item.pattern !== patternToRemove),
      });
    },
    [settings, updatePolicy],
  );

  const handleSaveBudgetField = useCallback(
    (field: "dailyMemberBudgetUsd" | "dailyWorkspaceBudgetUsd", rawDraft: string) => {
      const trimmed = rawDraft.trim();
      const setErr =
        field === "dailyMemberBudgetUsd" ? setMemberBudgetError : setWorkspaceBudgetError;

      if (!trimmed) {
        setErr(null);
        if ((effectivePolicies[field] ?? 0) !== 0) {
          void updatePolicy({ [field]: 0 });
        }
        return;
      }

      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100000) {
        setErr(t("settings.validationBudgetInvalid"));
        return;
      }

      const normalized = Number(parsed.toFixed(2));
      setErr(null);
      if ((effectivePolicies[field] ?? 0) !== normalized) {
        void updatePolicy({ [field]: normalized });
      }
    },
    [effectivePolicies, t, updatePolicy],
  );

  const enabledHostAdminCount = useMemo(() => {
    if (effectiveHostAdminMemberIds.length === 0) return 0;
    if (members.length === 0) return effectiveHostAdminMemberIds.length;
    const enabledSet = new Set(
      members.filter((m) => m.enabled !== false).map((m) => m.id.trim().toLowerCase()),
    );
    return effectiveHostAdminMemberIds.filter((id) => enabledSet.has(id.trim().toLowerCase()))
      .length;
  }, [effectiveHostAdminMemberIds, members]);

  const handleToggleHostAdmin = useCallback(
    (memberId: string) => {
      if (settings.status !== "ready") return;
      const normalized = memberId.trim().toLowerCase();
      const current = settings.values.hostAdminMemberIds ?? [];
      const exists = current.includes(normalized);
      if (!exists && current.length >= MAX_HOST_ADMIN_MEMBERS) {
        const limitMessage = t("settings.validationHostAdminLimit");
        setHostAdminError(limitMessage);
        toast.error(limitMessage);
        return;
      }
      const nextIds = exists
        ? current.filter((item) => item !== normalized)
        : [...current, normalized];
      setHostAdminError(null);
      void updatePolicy({ hostAdminMemberIds: nextIds });
    },
    [settings, t, toast, updatePolicy],
  );

  const handleAddHostAdmin = useCallback(() => {
    if (settings.status !== "ready") return;
    const normalized = hostAdminDraft.trim().toLowerCase();
    if (!normalized) return;
    if (!MEMBER_ID_PATTERN.test(normalized)) {
      setHostAdminError(t("settings.validationHostAdminInvalid"));
      return;
    }
    const current = settings.values.hostAdminMemberIds ?? [];
    if (current.includes(normalized)) {
      setHostAdminDraft("");
      setHostAdminError(null);
      return;
    }
    if (current.length >= MAX_HOST_ADMIN_MEMBERS) {
      setHostAdminError(t("settings.validationHostAdminLimit"));
      return;
    }
    setHostAdminDraft("");
    setHostAdminError(null);
    void updatePolicy({ hostAdminMemberIds: [...current, normalized] });
  }, [hostAdminDraft, settings, t, updatePolicy]);

  const handleSaveTeamHubGroupId = useCallback(
    (slug: string, rawVal: string) => {
      if (settings.status !== "ready") return;
      const trimmed = rawVal.trim();
      const currentMeta = settings.values.teamMetadata ?? {};
      const prevEntry = currentMeta[slug];
      if (!trimmed) {
        setHubGroupErrors((prev) => ({ ...prev, [slug]: null }));
        if (prevEntry?.hubGroupId === undefined) return;
        const nextMeta: Record<string, TeamMetadataEntry> = { ...currentMeta };
        const { hubGroupId: _removed, ...restEntry } = prevEntry;
        if (restEntry.displayName !== undefined || restEntry.description !== undefined) {
          nextMeta[slug] = restEntry;
        } else {
          delete nextMeta[slug];
        }
        void updatePolicy({ teamMetadata: nextMeta });
        return;
      }
      if (!/^[1-9]\d*$/.test(trimmed)) {
        setHubGroupErrors((prev) => ({
          ...prev,
          [slug]: t("settings.validationHubGroupIdInvalid"),
        }));
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        setHubGroupErrors((prev) => ({
          ...prev,
          [slug]: t("settings.validationHubGroupIdInvalid"),
        }));
        return;
      }
      setHubGroupErrors((prev) => ({ ...prev, [slug]: null }));
      if (prevEntry?.hubGroupId === parsed) return;
      const nextMeta: Record<string, TeamMetadataEntry> = {
        ...currentMeta,
        [slug]: {
          ...prevEntry,
          hubGroupId: parsed,
        },
      };
      void updatePolicy({ teamMetadata: nextMeta });
    },
    [settings, t, updatePolicy],
  );

  const deviceSelectOptions = useMemo(() => {
    const opts: Array<{ label: string; value: string }> = [
      { label: t("settings.deviceNoneOption"), value: NONE_DEVICE_MEMBER },
    ];
    for (const m of members) {
      if (m.enabled === false && m.id !== defaultMemberId) continue;
      opts.push({
        label: `${m.name} (@${m.id})`,
        value: m.id,
      });
    }
    if (defaultMemberId && !opts.some((opt) => opt.value === defaultMemberId)) {
      opts.push({
        label: `@${defaultMemberId}`,
        value: defaultMemberId,
      });
    }
    return opts;
  }, [defaultMemberId, members, t]);

  const retentionOptions = useMemo(() => {
    const daysSet = new Set(PRESET_RETENTION_DAYS);
    daysSet.add(effectivePolicies.retentionDays);
    return Array.from(daysSet)
      .sort((a, b) => a - b)
      .map((days) => ({
        label: t("settings.retentionDaysOption", { days }),
        value: String(days),
      }));
  }, [effectivePolicies.retentionDays, t]);

  const rawAuditRetentionDays =
    effectivePolicies.auditRetentionDays ?? DEFAULT_TEAM_COLLAB_SETTINGS.auditRetentionDays;
  const auditRetentionDays = Math.max(rawAuditRetentionDays, effectivePolicies.retentionDays);
  const auditRetentionOptions = useMemo(() => {
    const daysSet = new Set(
      PRESET_RETENTION_DAYS.filter((days) => days >= effectivePolicies.retentionDays),
    );
    daysSet.add(auditRetentionDays);
    return Array.from(daysSet)
      .sort((a, b) => a - b)
      .map((days) => ({
        label: t("settings.retentionDaysOption", { days }),
        value: String(days),
      }));
  }, [auditRetentionDays, effectivePolicies.retentionDays, t]);

  const effectiveTaskAutoArchiveHours =
    effectivePolicies.botThreadTaskAutoArchiveHours ?? DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS;
  const taskAutoArchiveOptions = useMemo(() => {
    const presetHours = [0, 1, 6, 12, 24, 72, 168];
    const hoursSet = new Set(presetHours);
    if (Number.isFinite(effectiveTaskAutoArchiveHours) && effectiveTaskAutoArchiveHours >= 0) {
      hoursSet.add(Math.trunc(effectiveTaskAutoArchiveHours));
    }
    return Array.from(hoursSet)
      .sort((a, b) => a - b)
      .map((hours) => {
        if (hours === 0) {
          return { label: t("settings.policyBotThreadTaskAutoArchiveOff"), value: "0" };
        }
        if (hours % 24 === 0 && hours >= 168) {
          return {
            label: t("settings.policyBotThreadTaskAutoArchiveDays", { days: hours / 24 }),
            value: String(hours),
          };
        }
        return {
          label: t("settings.policyBotThreadTaskAutoArchiveHours", { hours }),
          value: String(hours),
        };
      });
  }, [effectiveTaskAutoArchiveHours, t]);

  const titleLineOptions: readonly SegmentedOption<"1" | "2" | "3">[] = useMemo(
    () => [
      { value: "1", label: t("settings.sidebarTitleLines1") },
      { value: "2", label: t("settings.sidebarTitleLines2") },
      { value: "3", label: t("settings.sidebarTitleLines3") },
    ],
    [t],
  );

  const densityOptions: readonly SegmentedOption<SidebarDensityMode>[] = useMemo(
    () => [
      { value: "compact", label: t("settings.sidebarDensityCompact") },
      { value: "standard", label: t("settings.sidebarDensityStandard") },
      { value: "custom", label: t("settings.sidebarDensityCustom") },
    ],
    [t],
  );

  const textSizeOptions: readonly SegmentedOption<SidebarTextSize>[] = useMemo(
    () => [
      { value: "compact", label: t("settings.sidebarDensityAxisCompact") },
      { value: "standard", label: t("settings.sidebarDensityAxisStandard") },
      { value: "large", label: t("settings.sidebarDensityAxisLarge") },
    ],
    [t],
  );

  const rowHeightOptions: readonly SegmentedOption<SidebarRowHeight>[] = useMemo(
    () => [
      { value: "compact", label: t("settings.sidebarDensityAxisCompact") },
      { value: "standard", label: t("settings.sidebarDensityAxisStandard") },
      { value: "comfortable", label: t("settings.sidebarDensityAxisComfortable") },
    ],
    [t],
  );

  const indentationOptions: readonly SegmentedOption<SidebarIndentation>[] = useMemo(
    () => [
      { value: "compact", label: t("settings.sidebarDensityAxisTight") },
      { value: "standard", label: t("settings.sidebarDensityAxisStandard") },
      { value: "wide", label: t("settings.sidebarDensityAxisWide") },
    ],
    [t],
  );

  const labelLimitOptions: readonly SegmentedOption<SidebarLabelLimit>[] = useMemo(
    () => [
      { value: "1", label: "1" },
      { value: "2", label: "2" },
      { value: "3", label: "3" },
      { value: "all", label: t("settings.sidebarLabelLimitAll") },
    ],
    [t],
  );

  const languageOverrideOptions: readonly SegmentedOption<LanguageOverride>[] = useMemo(
    () => [
      { value: "auto", label: t("settings.languageOverrideAuto") },
      { value: "zh-CN", label: t("settings.languageOverrideZhCN") },
      { value: "en", label: t("settings.languageOverrideEn") },
    ],
    [t],
  );

  const customFieldRows: ReadonlyArray<{
    key: keyof SidebarCustomFields;
    label: string;
  }> = useMemo(
    () => [
      { key: "showProjectBranch", label: t("settings.customFieldProjectBranch") },
      { key: "showProgressAndElapsed", label: t("settings.customFieldProgressElapsed") },
      { key: "showPrConflict", label: t("settings.customFieldPrConflict") },
      { key: "showLinkedIssues", label: t("settings.customFieldLinkedIssues") },
      { key: "showPorts", label: t("settings.customFieldPorts") },
      { key: "showSetupStatus", label: t("settings.customFieldSetupStatus") },
      { key: "showLabels", label: t("settings.customFieldLabels") },
      { key: "showModelAndMode", label: t("settings.customFieldModelAndMode") },
      { key: "showDiffStat", label: t("settings.customFieldDiffStat") },
      { key: "showBackgroundWork", label: t("settings.customFieldBackgroundWork") },
      { key: "showNote", label: t("settings.customFieldNote") },
      { key: "showResultSummary", label: t("settings.customFieldResultSummary") },
    ],
    [t],
  );

  const handleOpenAddModal = useCallback(() => {
    setEditingMember(null);
    setForm({
      ...EMPTY_MEMBER_FORM,
      teams: [],
      teamInput: "",
      platformCredentials: [],
    });
    setFormError(null);
    setModalOpen(true);
  }, []);

  const handleOpenEditModal = useCallback((member: RosterMemberStatus) => {
    const existingPlatforms = member.credentials.platformCredentials ?? [];
    const drafts: PlatformCredentialDraft[] = existingPlatforms.map((entry) => ({
      localKey: allocateDraftKey(),
      id: entry.id,
      provider: entry.provider,
      serverUrl:
        entry.provider === "github" || entry.serverUrl === "https://github.com"
          ? ""
          : entry.serverUrl,
      username: entry.username ?? "",
      token: "",
      sshKeyPath: "",
      clearToken: false,
      clearSshKey: false,
      hasStoredToken: entry.hasToken,
      storedTokenPreview: entry.tokenPreview,
      hasStoredSshKey: entry.hasSshKey,
      storedSshKeyPreview: entry.sshKeyPathPreview,
      useDiscoveredLogin: null,
      discoveredChipKey: null,
      discoveredTokenPreview: null,
    }));

    const normalizedTeams = Array.from(
      new Set(
        (member.teams ?? [])
          .map((raw) => normalizeTeamSlug(raw))
          .filter((slug): slug is string => slug !== null),
      ),
    );

    setEditingMember(member);
    setForm({
      id: member.id,
      name: member.name,
      email: member.email,
      hubUserId: member.hubUserId !== undefined ? String(member.hubUserId) : "",
      teams: normalizedTeams,
      teamInput: "",
      enabled: member.enabled !== false,
      platformCredentials: drafts,
    });
    setFormError(null);
    setModalOpen(true);
  }, []);

  const handleToggleTeamSlug = useCallback((rawSlug: string) => {
    const slug = normalizeTeamSlug(rawSlug);
    if (!slug) return;
    setForm((prev) => {
      const exists = prev.teams.includes(slug);
      return {
        ...prev,
        teams: exists ? prev.teams.filter((tItem) => tItem !== slug) : [...prev.teams, slug],
      };
    });
    setFormError(null);
  }, []);

  const handleAddCustomTeam = useCallback(() => {
    const raw = form.teamInput
      .trim()
      .replace(/^@team:/i, "")
      .replace(/^team:/i, "")
      .toLowerCase();
    if (!raw) {
      return;
    }
    if (!TEAM_SLUG_PATTERN.test(raw)) {
      setFormError(t("settings.validationTeamInvalid"));
      return;
    }
    setForm((prev) => ({
      ...prev,
      teams: prev.teams.includes(raw) ? prev.teams : [...prev.teams, raw],
      teamInput: "",
    }));
    setFormError(null);
  }, [form.teamInput, t]);

  const unboundDiscoveredAccounts = useMemo(
    () => discoveredAccounts.filter((acc) => !acc.alreadyInRoster),
    [discoveredAccounts],
  );

  const effectiveBindMemberId = useMemo(() => {
    if (selectedBindMemberId && members.some((m) => m.id === selectedBindMemberId)) {
      return selectedBindMemberId;
    }
    if (defaultMemberId && members.some((m) => m.id === defaultMemberId)) {
      return defaultMemberId;
    }
    return members[0]?.id ?? null;
  }, [defaultMemberId, members, selectedBindMemberId]);

  const handleSyncAllHostAccounts = useCallback(async () => {
    if (syncingHostKey !== null) return;
    setSyncingHostKey("__all__");
    try {
      const res = await syncHostAccounts({
        overwriteExistingCredentials: true,
        actorMemberId: defaultMemberId,
        deviceReaderId: getDeviceReaderId(),
      });
      setMembers(res.members);
      setDiscoveredAccounts(res.discoveredAccounts);
      const unboundCount = res.discoveredAccounts.filter((acc) => !acc.alreadyInRoster).length;
      if (unboundCount > 0) {
        setUnboundPanelOpen(true);
      }
      if (!defaultMemberId && res.importedIds.length > 0) {
        setDefaultMemberId(res.importedIds[0]);
      }
      notifyRosterUpdated();
      if (res.importedIds.length > 0) {
        toast.show(t("settings.toastHostCredsSynced", { count: res.importedIds.length }), {
          variant: "success",
        });
      } else if (unboundCount > 0) {
        toast.show(t("settings.toastHostUnboundFound", { count: unboundCount }), {
          variant: "info",
        });
      } else {
        toast.show(t("settings.toastHostSyncUpToDate"), { variant: "info" });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("settings.toastSaveFailed", { error: msg }));
    } finally {
      setSyncingHostKey(null);
    }
  }, [defaultMemberId, setDefaultMemberId, syncHostAccounts, syncingHostKey, t, toast]);

  const handleAttachHostAccountToMember = useCallback(
    async (acc: DiscoveredHostAccount, targetMemberId: string) => {
      if (syncingHostKey !== null) return;
      const syncKey = `${acc.source}:${acc.loginName}`;
      setSyncingHostKey(syncKey);
      try {
        const res = await syncHostAccounts({
          loginNames: [syncKey],
          targetMemberId,
          overwriteExistingCredentials: true,
          actorMemberId: defaultMemberId,
          deviceReaderId: getDeviceReaderId(),
        });
        setMembers(res.members);
        setDiscoveredAccounts(res.discoveredAccounts);
        if (!defaultMemberId && targetMemberId) {
          setDefaultMemberId(targetMemberId);
        }
        notifyRosterUpdated();
        if (res.importedIds.includes(targetMemberId)) {
          toast.show(t("settings.toastHostAccountBound", { id: targetMemberId }), {
            variant: "success",
          });
        } else {
          toast.show(t("settings.toastHostAccountNoSecrets"), { variant: "info" });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("settings.toastSaveFailed", { error: msg }));
      } finally {
        setSyncingHostKey(null);
      }
    },
    [defaultMemberId, setDefaultMemberId, syncHostAccounts, syncingHostKey, t, toast],
  );

  const handleSyncSingleHostAccount = useCallback(
    async (acc: DiscoveredHostAccount, overwriteExistingCredentials: boolean) => {
      if (syncingHostKey !== null) return;
      const syncKey = `${acc.source}:${acc.loginName}`;
      setSyncingHostKey(syncKey);
      try {
        const res = await syncHostAccounts({
          loginNames: [syncKey],
          overwriteExistingCredentials,
          actorMemberId: defaultMemberId,
          deviceReaderId: getDeviceReaderId(),
        });
        setMembers(res.members);
        setDiscoveredAccounts(res.discoveredAccounts);
        const targetId = res.importedIds[0] ?? acc.suggestedId;
        if (!defaultMemberId && targetId) {
          setDefaultMemberId(targetId);
        }
        notifyRosterUpdated();
        toast.show(
          overwriteExistingCredentials
            ? t("settings.toastHostCredsResynced", { id: targetId })
            : t("settings.toastHostAccountImported", { id: targetId }),
          { variant: "success" },
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("settings.toastSaveFailed", { error: msg }));
      } finally {
        setSyncingHostKey(null);
      }
    },
    [defaultMemberId, setDefaultMemberId, syncHostAccounts, syncingHostKey, t, toast],
  );

  const handleSelectDiscoveredInModal = useCallback(
    (acc: DiscoveredHostAccount) => {
      const chipKey = `${acc.source}:${acc.loginName}`;
      setForm((prev) => {
        // Fill author profile fields only when creating a new member and fields are empty
        const nextId = !editingMember && !prev.id.trim() ? acc.suggestedId : prev.id;
        const nextName = !editingMember && !prev.name.trim() ? acc.suggestedName : prev.name;
        const nextEmail = !editingMember && !prev.email.trim() ? acc.suggestedEmail : prev.email;

        if (acc.source === "git-global") {
          return {
            ...prev,
            id: nextId,
            name: nextName,
            email: nextEmail,
          };
        }

        const nextProvider: GitProviderKind = acc.gitProvider ?? "gitea";
        const rawServerUrl =
          nextProvider === "github" || acc.giteaUrl === "https://github.com"
            ? ""
            : (acc.giteaUrl ?? "");
        const normalizedTarget = normalizeServerUrlForCompare(nextProvider, rawServerUrl);
        const accLowerUser = acc.giteaUsername?.trim().toLowerCase() ?? null;

        const existingMatchedIdx = prev.platformCredentials.findIndex((entry) => {
          if (entry.discoveredChipKey === chipKey) {
            return true;
          }
          if (
            entry.provider !== nextProvider ||
            !normalizedTarget ||
            normalizeServerUrlForCompare(entry.provider, entry.serverUrl) !== normalizedTarget
          ) {
            return false;
          }
          const entryLowerUser = entry.username.trim().toLowerCase();
          if (accLowerUser && entryLowerUser) {
            return entryLowerUser === accLowerUser;
          }
          return true;
        });
        if (existingMatchedIdx >= 0) {
          return {
            ...prev,
            id: nextId,
            name: nextName,
            email: nextEmail,
            platformCredentials: prev.platformCredentials.filter(
              (_, idx) => idx !== existingMatchedIdx,
            ),
          };
        }

        const rawSshPreview = acc.sshKeyPathPreview?.trim() ?? "";
        const isFullSshPath =
          !rawSshPreview.startsWith("…/") &&
          (rawSshPreview.startsWith("~/") || rawSshPreview.startsWith("/"));
        const canBindHostToken = acc.hasToken || acc.hasSshKey;

        // If an entry already exists for the same (provider, serverUrl) with another username, update it in place; otherwise append
        const matchIdx = prev.platformCredentials.findIndex(
          (entry) =>
            entry.provider === nextProvider &&
            normalizeServerUrlForCompare(entry.provider, entry.serverUrl) === normalizedTarget,
        );

        const nextDrafts = [...prev.platformCredentials];
        if (matchIdx >= 0) {
          const target = nextDrafts[matchIdx];
          nextDrafts[matchIdx] = {
            ...target,
            username: acc.giteaUsername ?? target.username,
            token: "",
            clearToken: false,
            clearSshKey: acc.hasSshKey ? false : target.clearSshKey,
            sshKeyPath:
              acc.hasSshKey && !canBindHostToken && isFullSshPath
                ? rawSshPreview
                : target.sshKeyPath,
            useDiscoveredLogin: canBindHostToken ? chipKey : null,
            discoveredChipKey: chipKey,
            discoveredTokenPreview: acc.tokenPreview,
          };
        } else {
          nextDrafts.push({
            localKey: allocateDraftKey(),
            provider: nextProvider,
            serverUrl: rawServerUrl,
            username: acc.giteaUsername ?? "",
            token: "",
            sshKeyPath: acc.hasSshKey && !canBindHostToken && isFullSshPath ? rawSshPreview : "",
            clearToken: false,
            clearSshKey: false,
            hasStoredToken: false,
            storedTokenPreview: null,
            hasStoredSshKey: false,
            storedSshKeyPreview: null,
            useDiscoveredLogin: canBindHostToken ? chipKey : null,
            discoveredChipKey: chipKey,
            discoveredTokenPreview: acc.tokenPreview,
          });
        }

        return {
          ...prev,
          id: nextId,
          name: nextName,
          email: nextEmail,
          platformCredentials: nextDrafts,
        };
      });
    },
    [editingMember],
  );

  const handleAddCredentialDraft = useCallback(() => {
    setForm((prev) => {
      const usedProviders = new Set(prev.platformCredentials.map((c) => c.provider));
      const nextProvider: GitProviderKind =
        PROVIDER_ADD_ORDER.find((p) => !usedProviders.has(p)) ??
        detectedServerHint?.gitProvider ??
        "gitea";
      let defaultUrl = "";
      if (
        nextProvider !== "github" &&
        detectedServerHint?.serverUrl &&
        detectedServerHint.gitProvider === nextProvider
      ) {
        defaultUrl = detectedServerHint.serverUrl;
      }
      return {
        ...prev,
        platformCredentials: [
          ...prev.platformCredentials,
          {
            localKey: allocateDraftKey(),
            provider: nextProvider,
            serverUrl: defaultUrl,
            username: "",
            token: "",
            sshKeyPath: "",
            clearToken: false,
            clearSshKey: false,
            hasStoredToken: false,
            storedTokenPreview: null,
            hasStoredSshKey: false,
            storedSshKeyPreview: null,
            useDiscoveredLogin: null,
            discoveredChipKey: null,
            discoveredTokenPreview: null,
          },
        ],
      };
    });
  }, [detectedServerHint]);

  const handleRemoveCredentialDraft = useCallback((localKey: string) => {
    setForm((prev) => ({
      ...prev,
      platformCredentials: prev.platformCredentials.filter((c) => c.localKey !== localKey),
    }));
  }, []);

  const handleUpdateCredentialDraft = useCallback(
    (localKey: string, updater: (draft: PlatformCredentialDraft) => PlatformCredentialDraft) => {
      setForm((prev) => ({
        ...prev,
        platformCredentials: prev.platformCredentials.map((c) =>
          c.localKey === localKey ? updater(c) : c,
        ),
      }));
    },
    [],
  );

  const editingMemberHasAnyRemoteCreds = Boolean(
    editingMember?.credentials.platformCredentials?.length ||
    editingMember?.credentials.hasHttpToken ||
    editingMember?.credentials.hasGiteaToken ||
    editingMember?.credentials.hasGithubToken ||
    editingMember?.credentials.hasSshKey,
  );

  const handleSaveMember = useCallback(async () => {
    if (savingMember) return;
    const failValidation = (message: string) => {
      setFormError(message);
      toast.error(message);
    };
    const trimmedId = (editingMember ? editingMember.id : form.id).trim();
    const trimmedName = form.name.trim();
    const trimmedEmail = form.email.trim();

    if (!MEMBER_ID_PATTERN.test(trimmedId)) {
      failValidation(t("settings.validationIdInvalid"));
      return;
    }
    if (trimmedId === SYSTEM_BOT_MEMBER_ID) {
      failValidation(t("settings.validationIdReserved"));
      return;
    }
    if (!trimmedName) {
      failValidation(t("settings.validationNameRequired"));
      return;
    }
    if (trimmedEmail.length < 3 || !trimmedEmail.includes("@") || /\s/.test(trimmedEmail)) {
      failValidation(t("settings.validationEmailInvalid"));
      return;
    }

    const trimmedHubUserId = form.hubUserId.trim();
    let parsedHubUserId: number | undefined;
    if (trimmedHubUserId.length > 0) {
      if (!/^[1-9]\d*$/.test(trimmedHubUserId)) {
        failValidation(t("settings.validationHubUserIdInvalid"));
        return;
      }
      const candidate = Number(trimmedHubUserId);
      if (!Number.isSafeInteger(candidate) || candidate <= 0) {
        failValidation(t("settings.validationHubUserIdInvalid"));
        return;
      }
      parsedHubUserId = candidate;
    }

    const platformInputs: PlatformCredentialInput[] = [];
    for (const draft of form.platformCredentials) {
      const trimmedServerUrl = draft.serverUrl.trim();
      if (draft.provider !== "github" && trimmedServerUrl) {
        let validUrl = false;
        try {
          const parsed = new URL(trimmedServerUrl);
          validUrl =
            (parsed.protocol === "http:" || parsed.protocol === "https:") &&
            Boolean(parsed.hostname);
        } catch {
          validUrl = false;
        }
        if (!validUrl) {
          failValidation(t("settings.validationServerUrlInvalid"));
          return;
        }
      }

      const willHaveToken =
        !draft.clearToken &&
        Boolean(draft.token.trim() || draft.useDiscoveredLogin || draft.hasStoredToken);
      const willHaveSsh =
        !draft.clearSshKey &&
        Boolean(draft.sshKeyPath.trim() || draft.useDiscoveredLogin || draft.hasStoredSshKey);
      const isMetadataOnlyGitea =
        draft.provider === "gitea" && Boolean(trimmedServerUrl || draft.username.trim());
      if (!willHaveToken && !willHaveSsh && !isMetadataOnlyGitea) {
        failValidation(t("settings.validationCredentialEmpty"));
        return;
      }

      let tokenValue: string | null | undefined;
      if (draft.clearToken) {
        tokenValue = null;
      } else if (draft.token.trim()) {
        tokenValue = draft.token.trim();
      }

      let sshValue: string | null | undefined;
      if (draft.clearSshKey) {
        sshValue = null;
      } else if (draft.sshKeyPath.trim()) {
        sshValue = draft.sshKeyPath.trim();
      }

      let resolvedUrl: string | null | undefined;
      if (draft.provider === "github") {
        resolvedUrl = "https://github.com";
      } else if (trimmedServerUrl) {
        resolvedUrl = trimmedServerUrl;
      } else {
        resolvedUrl = null;
      }

      platformInputs.push({
        ...(draft.id ? { id: draft.id } : {}),
        provider: draft.provider,
        serverUrl: resolvedUrl,
        username: draft.username.trim() || null,
        ...(tokenValue !== undefined ? { token: tokenValue } : {}),
        ...(sshValue !== undefined ? { sshKeyPath: sshValue } : {}),
        ...(draft.useDiscoveredLogin ? { useDiscoveredLogin: draft.useDiscoveredLogin } : {}),
      });
    }

    const credentials: MemberCredentialsInput = {
      platformCredentials: platformInputs,
    };

    const firstNonGithub = form.platformCredentials.find((c) => c.provider !== "github");
    const firstGithub = form.platformCredentials.find((c) => c.provider === "github");
    const primaryDraft = firstNonGithub ?? firstGithub;

    setSavingMember(true);
    setFormError(null);
    try {
      const res = await upsertMember({
        member: {
          id: trimmedId,
          name: trimmedName,
          email: trimmedEmail,
          hubUserId: parsedHubUserId,
          teams: form.teams,
          gitProvider: primaryDraft?.provider,
          gitUsername: primaryDraft?.username.trim() || undefined,
          giteaUsername: firstNonGithub?.username.trim() || undefined,
          githubUsername: firstGithub?.username.trim() || undefined,
          enabled: form.enabled,
        },
        credentials,
        actorMemberId: defaultMemberId,
        deviceReaderId: getDeviceReaderId(),
      });
      if (!defaultMemberId && res.member.enabled !== false) {
        setDefaultMemberId(res.member.id);
      } else if (defaultMemberId === res.member.id && res.member.enabled === false) {
        setDefaultMemberId(null);
      }
      notifyRosterUpdated();
      toast.show(t("settings.toastMemberSaved", { id: res.member.id }), {
        variant: "success",
      });
      setModalOpen(false);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setFormError(msg);
      toast.error(t("settings.toastSaveFailed", { error: msg }));
    } finally {
      setSavingMember(false);
    }
  }, [
    defaultMemberId,
    editingMember,
    form,
    savingMember,
    setDefaultMemberId,
    t,
    toast,
    upsertMember,
  ]);

  const handleConfirmRemove = useCallback(async () => {
    if (!confirmRemoveTarget || removingMember) return;
    setRemovingMember(true);
    try {
      const targetId = confirmRemoveTarget.id;
      await removeMember({
        memberId: targetId,
        actorMemberId: defaultMemberId,
        deviceReaderId: getDeviceReaderId(),
      });
      if (defaultMemberId === targetId) {
        setDefaultMemberId(null);
      }
      notifyRosterUpdated();
      toast.show(t("settings.toastMemberRemoved", { id: targetId }), {
        variant: "info",
      });
      setConfirmRemoveTarget(null);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("settings.toastSaveFailed", { error: msg }));
    } finally {
      setRemovingMember(false);
    }
  }, [
    confirmRemoveTarget,
    defaultMemberId,
    removeMember,
    removingMember,
    setDefaultMemberId,
    t,
    toast,
  ]);

  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);
  const isCompactOrTouch = layout.compact || layout.platform !== "web";
  let effectiveSidebarDensityMode: SidebarDensityMode = sidebarPrefs.densityMode;
  if (!sidebarPrefs.densityModeUserSet && isCompactOrTouch) {
    effectiveSidebarDensityMode = "compact";
  }
  const policiesEditable = settings.status === "ready" && !settings.saving;
  const officeSharePresenceSummary =
    botsSettings?.status !== "ready" || botsSettings.values?.office?.sharePresenceSummary !== false;
  const officePrivacyEditable = botsSettings?.status === "ready" && !botsSettings.saving;

  if (settings.status === "loading" && loadingRoster) {
    return (
      <View style={styles.loadingWrap}>
        <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
          {t("settings.loading")}
        </Text>
      </View>
    );
  }

  return (
    <>
      <View
        testID="settings-screen-container"
        style={[styles.settingsContainer, !layout.compact && styles.settingsContainerDesktop]}
      >
        {/* 1. Device Identity Section */}
        <SettingsSection title={t("settings.deviceSection")} info={t("settings.deviceInfo")}>
          <SettingsCard>
            <ResponsiveSettingsSelect
              label={t("settings.deviceMemberLabel")}
              hint={
                layout.platform === "web"
                  ? t("settings.deviceHintWeb")
                  : t("settings.deviceHintNative")
              }
              value={defaultMemberId ?? NONE_DEVICE_MEMBER}
              options={deviceSelectOptions}
              compact={layout.compact}
              theme={theme}
              onValueChange={(next) =>
                setDefaultMemberId(next === NONE_DEVICE_MEMBER ? null : next)
              }
            />
            <ResponsiveSettingsRow
              label={t("settings.languageOverrideLabel")}
              hint={t("settings.languageOverrideHint", { hostLocale: hostLocale || "unknown" })}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<LanguageOverride>
                options={languageOverrideOptions}
                value={sidebarPrefs.languageOverride}
                onChange={(val) => updateSidebarPrefs({ languageOverride: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            <SettingsAction
              label={t("settings.openUsageLabel")}
              hint={t("settings.openUsageHint")}
              actionLabel={t("settings.openUsageAction")}
              onPress={onOpenUsage}
            />
          </SettingsCard>
        </SettingsSection>

        {/* 1a. Device Notification Filter Section */}
        <SettingsSection title={t("settings.notifySection")} info={t("settings.notifyInfo")}>
          <SettingsCard>
            {(() => {
              if (notifyFilterLoading) {
                return <SettingsRow key="loading" label={t("settings.notifyLoading")} />;
              }
              if (notifyFilterLoadError) {
                return (
                  <SettingsAction
                    key="load-error"
                    label={t("settings.notifyLoadFailed")}
                    hint={t("settings.notifyLoadFailedHint")}
                    actionLabel={t("settings.notifyRetryAction")}
                    onPress={() => setNotifyFilterRefreshVersion((prev) => prev + 1)}
                  />
                );
              }
              if (!notifyFilterSupported) {
                return (
                  <SettingsRow
                    key="unsupported"
                    label={t("settings.notifyUnsupported")}
                    hint={t("settings.notifyUnsupportedHint")}
                  />
                );
              }

              const rows: React.ReactNode[] = [
                <ResponsiveSettingsRow
                  key="mode"
                  label={t("settings.notifyModeLabel")}
                  hint={t("settings.notifyModeHint")}
                  compact={layout.compact}
                  theme={theme}
                >
                  <SegmentedTabs<"all" | "selected">
                    options={notifyModeOptions}
                    value={notifyFilter.mode}
                    onChange={handleNotifyModeChange}
                    theme={theme}
                    compactLayout={layout.compact}
                    disabled={notifyControlsDisabled}
                  />
                </ResponsiveSettingsRow>,
              ];

              if (notifyFilter.mode === "selected") {
                if (showQuickOnlyMeAction && defaultMemberId) {
                  rows.push(
                    <SettingsAction
                      key="quick-only-me"
                      label={t("settings.notifyQuickOnlyMeLabel", { id: defaultMemberId })}
                      hint={t("settings.notifyQuickOnlyMeHint")}
                      actionLabel={t("settings.notifyQuickOnlyMeAction", { id: defaultMemberId })}
                      disabled={notifyControlsDisabled}
                      onPress={() =>
                        void saveNotificationFilter({
                          ...notifyFilter,
                          mode: "selected",
                          ownerIds: [defaultMemberId],
                          includeUnclaimed: false,
                          includeSystemBot: false,
                        })
                      }
                    />,
                  );
                }

                rows.push(
                  <View key="members" style={styles.notifyMembersBlock}>
                    <View style={styles.stepHeaderBlock}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                        {t("settings.notifyMembersLabel")}
                      </Text>
                      <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                        {t("settings.notifyMembersHint")}
                      </Text>
                    </View>

                    {notifyMemberChoices.length === 0 ? (
                      <Text
                        style={[styles.notifyEmptyText, { color: theme.colors.foregroundMuted }]}
                      >
                        {t("settings.notifyMembersEmpty")}
                      </Text>
                    ) : (
                      <View style={styles.notifyChipsRow}>
                        {notifyMemberChoices.map((choice) => {
                          const selected = notifyFilter.ownerIds.includes(choice.id);
                          return (
                            <Pressable
                              key={choice.id}
                              accessibilityRole="button"
                              accessibilityLabel={choice.label}
                              accessibilityState={{ selected, disabled: notifyControlsDisabled }}
                              disabled={notifyControlsDisabled}
                              onPress={() => handleToggleNotifyOwner(choice.id)}
                              style={({ pressed }) => [
                                styles.quickFillChip,
                                {
                                  minHeight: layout.compact ? 40 : 32,
                                  backgroundColor: selected
                                    ? theme.colors.surface2
                                    : theme.colors.surface0,
                                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                                  opacity: notifyControlsDisabled ? 0.5 : 1,
                                },
                                !notifyControlsDisabled && pressed && { opacity: 0.78 },
                              ]}
                            >
                              <Icon
                                name={selected ? "Check" : "UserCheck"}
                                size={12}
                                color={
                                  selected ? theme.colors.accent : theme.colors.foregroundMuted
                                }
                              />
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.quickFillChipText,
                                  {
                                    color: selected
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                  },
                                ]}
                              >
                                {choice.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}

                    {notifyFilterPaused ? (
                      <Text
                        style={[styles.notifyPausedText, { color: theme.colors.statusWarning }]}
                      >
                        {t("settings.notifyPausedHint")}
                      </Text>
                    ) : null}
                  </View>,
                  <SettingsSwitch
                    key="include-unclaimed"
                    label={t("settings.notifyIncludeUnclaimedLabel")}
                    hint={t("settings.notifyIncludeUnclaimedHint")}
                    value={notifyFilter.includeUnclaimed}
                    disabled={notifyControlsDisabled}
                    onValueChange={(val) =>
                      void saveNotificationFilter({
                        ...notifyFilter,
                        includeUnclaimed: val,
                      })
                    }
                  />,
                  <SettingsSwitch
                    key="include-bot"
                    label={t("settings.notifyIncludeBotLabel")}
                    hint={t("settings.notifyIncludeBotHint")}
                    value={notifyFilter.includeSystemBot}
                    disabled={notifyControlsDisabled}
                    onValueChange={(val) =>
                      void saveNotificationFilter({
                        ...notifyFilter,
                        includeSystemBot: val,
                      })
                    }
                  />,
                );
              }

              rows.push(
                <SettingsSwitch
                  key="event-finished"
                  label={t("settings.notifyEventFinished")}
                  hint={t("settings.notifyEventFinishedHint")}
                  value={notifyFilter.events.agentFinished}
                  disabled={notifyControlsDisabled}
                  onValueChange={(val) => handleToggleNotifyEvent("agentFinished", val)}
                />,
                <SettingsSwitch
                  key="event-permission"
                  label={t("settings.notifyEventPermission")}
                  hint={t("settings.notifyEventPermissionHint")}
                  value={notifyFilter.events.agentPermission}
                  disabled={notifyControlsDisabled}
                  onValueChange={(val) => handleToggleNotifyEvent("agentPermission", val)}
                />,
                <SettingsSwitch
                  key="event-error"
                  label={t("settings.notifyEventError")}
                  hint={t("settings.notifyEventErrorHint")}
                  value={notifyFilter.events.agentError}
                  disabled={notifyControlsDisabled}
                  onValueChange={(val) => handleToggleNotifyEvent("agentError", val)}
                />,
                <SettingsSwitch
                  key="event-terminal"
                  label={t("settings.notifyEventTerminal")}
                  hint={t("settings.notifyEventTerminalHint")}
                  value={notifyFilter.events.terminal}
                  disabled={notifyControlsDisabled}
                  onValueChange={(val) => handleToggleNotifyEvent("terminal", val)}
                />,
                <SettingsSwitch
                  key="event-plugin"
                  label={t("settings.notifyEventPlugin")}
                  hint={t("settings.notifyEventPluginHint")}
                  value={notifyFilter.events.plugin}
                  disabled={notifyControlsDisabled}
                  onValueChange={(val) => handleToggleNotifyEvent("plugin", val)}
                />,
                <SettingsRow
                  key="native-reminder"
                  label={t("settings.notifyNativeReminder")}
                  hint={t("settings.notifyNativeReminderHint")}
                />,
              );

              if (syncableHosts.length > 1) {
                rows.push(
                  <SettingsAction
                    key="sync-hosts"
                    label={t("settings.notifySyncHostsLabel")}
                    hint={t("settings.notifySyncHostsHint")}
                    actionLabel={
                      syncingNotifyHosts
                        ? t("settings.notifySyncingHostsAction")
                        : t("settings.notifySyncHostsAction")
                    }
                    disabled={notifyControlsDisabled}
                    onPress={() => void handleSyncNotificationFilterAllHosts()}
                  />,
                );
              }

              return rows;
            })()}
          </SettingsCard>
        </SettingsSection>

        {/* 1b. Sidebar View Preferences Section */}
        <SettingsSection
          title={t("settings.sidebarSection")}
          info={t("settings.sidebarSectionInfo")}
        >
          <SettingsCard>
            <SettingsRow
              label={t("settings.sidebarEnableGuideLabel")}
              hint={t("settings.sidebarEnableGuideHint")}
            />
            <ResponsiveSettingsRow
              label={t("settings.sidebarDensityLabel")}
              hint={t("settings.sidebarDensityHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SidebarDensityMode>
                options={densityOptions}
                value={effectiveSidebarDensityMode}
                onChange={(val) =>
                  updateSidebarPrefs({ densityMode: val, densityModeUserSet: true })
                }
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            {effectiveSidebarDensityMode !== "compact" ? (
              <ResponsiveSettingsRow
                label={t("settings.sidebarLabelLimitLabel")}
                hint={t("settings.sidebarLabelLimitHint")}
                compact={layout.compact}
                theme={theme}
              >
                <SegmentedTabs<SidebarLabelLimit>
                  options={labelLimitOptions}
                  value={sidebarPrefs.labelLimit}
                  onChange={(val) => updateSidebarPrefs({ labelLimit: val })}
                  theme={theme}
                  compactLayout={layout.compact}
                />
              </ResponsiveSettingsRow>
            ) : null}
            {effectiveSidebarDensityMode === "custom"
              ? customFieldRows.map((field) => (
                  <SettingsSwitch
                    key={field.key}
                    label={field.label}
                    value={sidebarPrefs.customFields[field.key]}
                    onValueChange={(val) =>
                      updateSidebarPrefs((prev) => {
                        const nextCustomFields = {
                          ...prev.customFields,
                          [field.key]: val,
                        };
                        const mappedKey = CUSTOM_FIELD_TO_FIELD_PLACEMENT[field.key];
                        if (!mappedKey) {
                          return { customFields: nextCustomFields };
                        }
                        const defaultLine =
                          DEFAULT_SIDEBAR_FIELD_PLACEMENTS[mappedKey] !== "hidden"
                            ? DEFAULT_SIDEBAR_FIELD_PLACEMENTS[mappedKey]
                            : "line3";
                        return {
                          customFields: nextCustomFields,
                          fieldPlacements: {
                            ...prev.fieldPlacements,
                            [mappedKey]: val ? defaultLine : "hidden",
                          },
                        };
                      })
                    }
                  />
                ))
              : null}
            <ResponsiveSettingsRow
              label={t("settings.sidebarTextSizeLabel")}
              hint={t("settings.sidebarTextSizeHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SidebarTextSize>
                options={textSizeOptions}
                value={sidebarPrefs.textSize}
                onChange={(val) => updateSidebarPrefs({ textSize: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.sidebarRowHeightLabel")}
              hint={t("settings.sidebarRowHeightHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SidebarRowHeight>
                options={rowHeightOptions}
                value={sidebarPrefs.rowHeight}
                onChange={(val) => updateSidebarPrefs({ rowHeight: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.sidebarIndentationLabel")}
              hint={t("settings.sidebarIndentationHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<SidebarIndentation>
                options={indentationOptions}
                value={sidebarPrefs.indentation}
                onChange={(val) => updateSidebarPrefs({ indentation: val })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.sidebarTitleLinesLabel")}
              hint={t("settings.sidebarTitleLinesHint")}
              compact={layout.compact}
              theme={theme}
            >
              <SegmentedTabs<"1" | "2" | "3">
                options={titleLineOptions}
                value={String(sidebarPrefs.titleLines) as "1" | "2" | "3"}
                onChange={(val) => updateSidebarPrefs({ titleLines: Number(val) as 1 | 2 | 3 })}
                theme={theme}
                compactLayout={layout.compact}
              />
            </ResponsiveSettingsRow>
            <SettingsSwitch
              label={t("settings.sidebarManualOrderLabel")}
              hint={t("settings.sidebarManualOrderHint")}
              value={sidebarPrefs.manualOrder}
              onValueChange={(val) => updateSidebarPrefs({ manualOrder: val })}
            />
            <SettingsSwitch
              label={t("settings.sidebarStickyHeadersLabel")}
              hint={t("settings.sidebarStickyHeadersHint")}
              value={sidebarPrefs.stickyHeaders}
              onValueChange={(val) => updateSidebarPrefs({ stickyHeaders: val })}
            />
            <SettingsSwitch
              label={t("settings.sidebarTasksHeaderButtonLabel")}
              hint={t("settings.sidebarTasksHeaderButtonHint")}
              value={sidebarPrefs.showTasksHeaderButton}
              onValueChange={(val) => updateSidebarPrefs({ showTasksHeaderButton: val })}
            />
            {layout.platform === "web" ? (
              <SettingsSwitch
                label={t("settings.sidebarBracketShortcutsLabel")}
                hint={t("settings.sidebarBracketShortcutsHint")}
                value={sidebarPrefs.useBracketHistoryShortcuts}
                onValueChange={(val) => updateSidebarPrefs({ useBracketHistoryShortcuts: val })}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>

        {/* 1c. Sound Alerts & Voice Routing Section */}
        <SoundSettingsSection
          theme={theme}
          layout={layout}
          members={members}
          defaultMemberId={defaultMemberId}
          hostSoundSettings={effectiveSoundAlerts}
          hostEditable={policiesEditable}
          hostSaving={settings.status === "ready" ? settings.saving : false}
          syncableSoundHosts={syncableSoundHosts}
          onSaveHostSoundSettings={handleSaveHostSoundSettings}
        />

        {/* 1d. Rule-Based Naming Section */}
        <NamingSettingsSection
          theme={theme}
          layout={layout}
          hostNamingSettings={effectiveNamingSettings}
          hostEditable={policiesEditable}
          hostSaving={settings.status === "ready" ? settings.saving : false}
          syncableNamingHosts={syncableNamingHosts}
          onSaveHostNamingSettings={handleSaveHostNamingSettings}
        />

        {/* 1e. Model Routing & Dispatch Guardrails Section */}
        <ModelRoutingSettingsSection
          theme={theme}
          layout={layout}
          hostId={host?.id}
          hostModelRoutingSettings={effectiveModelRoutingSettings}
          hostEditable={policiesEditable}
          hostSaving={settings.status === "ready" ? settings.saving : false}
          defaultExpanded={defaultExpandRouting}
          onSaveHostModelRoutingSettings={handleSaveHostModelRoutingSettings}
        />

        {/* 2. Team Roster & Masked Credentials Section */}
        <SettingsSection title={t("settings.rosterSection")} info={t("settings.rosterInfo")}>
          <SettingsCard>
            {(() => {
              const rosterRows: React.ReactNode[] = [
                <SettingsAction
                  key="add-member"
                  label={t("settings.addMemberLabel")}
                  hint={t("settings.addMemberHint")}
                  actionLabel={t("settings.addMemberAction")}
                  onPress={handleOpenAddModal}
                />,
                <SettingsAction
                  key="sync-host"
                  label={t("settings.syncHostLabel")}
                  hint={t("settings.syncHostHint")}
                  actionLabel={
                    syncingHostKey === "__all__"
                      ? t("settings.syncingHostAction")
                      : t("settings.syncHostAction")
                  }
                  disabled={syncingHostKey !== null}
                  onPress={() => void handleSyncAllHostAccounts()}
                />,
              ];

              if (unboundDiscoveredAccounts.length > 0) {
                rosterRows.push(
                  <SettingsAction
                    key="unbound-banner"
                    label={t("settings.unboundHostBannerLabel", {
                      count: unboundDiscoveredAccounts.length,
                    })}
                    hint={t("settings.unboundHostBannerHint")}
                    actionLabel={
                      unboundPanelOpen
                        ? t("settings.unboundHostCollapseAction")
                        : t("settings.unboundHostReviewAction")
                    }
                    onPress={() => setUnboundPanelOpen((prev) => !prev)}
                  />,
                );

                if (unboundPanelOpen) {
                  const showBindTargetSelector =
                    members.length > 1 &&
                    Boolean(effectiveBindMemberId) &&
                    unboundDiscoveredAccounts.some(
                      (item) => item.source !== "git-global" && (item.hasToken || item.hasSshKey),
                    );
                  const newMemberActionLabel =
                    members.length > 0
                      ? t("settings.importAsNewMemberAction")
                      : t("settings.importAsMemberAction");

                  rosterRows.push(
                    <View
                      key="unbound-panel"
                      style={[
                        styles.discoveredContainer,
                        { backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      {showBindTargetSelector ? (
                        <View style={styles.bindTargetBlock}>
                          <Text
                            style={[
                              styles.discoveredSectionHeading,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {t("settings.unboundBindTargetLabel")}
                          </Text>
                          <View style={styles.notifyChipsRow}>
                            {members.map((m) => {
                              const isTarget = effectiveBindMemberId === m.id;
                              return (
                                <Pressable
                                  key={m.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={`@${m.id}`}
                                  accessibilityState={{ selected: isTarget }}
                                  disabled={syncingHostKey !== null}
                                  onPress={() => setSelectedBindMemberId(m.id)}
                                  style={({ pressed }) => [
                                    styles.quickFillChip,
                                    {
                                      minHeight: layout.compact ? 36 : 28,
                                      backgroundColor: isTarget
                                        ? theme.colors.surface2
                                        : theme.colors.surface0,
                                      borderColor: isTarget
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                    pressed && { opacity: 0.78 },
                                  ]}
                                >
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.quickFillChipText,
                                      {
                                        color: isTarget
                                          ? theme.colors.foreground
                                          : theme.colors.foregroundMuted,
                                        fontFamily: mono,
                                      },
                                    ]}
                                  >
                                    @{m.id}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      ) : null}

                      {unboundDiscoveredAccounts.map((acc, idx) => {
                        const isBusy = syncingHostKey === `${acc.source}:${acc.loginName}`;
                        const discoveredBadges = buildDiscoveredAccountCredentialBadges(acc);
                        const displayPrimary =
                          acc.source === "git-global"
                            ? acc.suggestedName
                            : acc.giteaUsername || acc.loginName;
                        const showSecondaryLogin =
                          acc.source !== "git-global" &&
                          Boolean(acc.giteaUsername && acc.loginName !== acc.giteaUsername);
                        const canBindToMember = Boolean(
                          effectiveBindMemberId &&
                          acc.source !== "git-global" &&
                          (acc.hasToken || acc.hasSshKey),
                        );

                        return (
                          <View
                            key={`${acc.source}:${acc.loginName}`}
                            style={[
                              styles.discoveredRow,
                              {
                                borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                                borderTopColor: theme.colors.border,
                              },
                            ]}
                          >
                            <View style={styles.memberInfoCol}>
                              <View style={styles.memberTitleLine}>
                                <Text
                                  style={[
                                    styles.memberNameText,
                                    { color: theme.colors.foreground },
                                  ]}
                                >
                                  {displayPrimary}
                                </Text>
                                {showSecondaryLogin ? (
                                  <Text
                                    style={[
                                      styles.memberHandleText,
                                      {
                                        color: theme.colors.foregroundMuted,
                                        fontFamily: mono,
                                      },
                                    ]}
                                  >
                                    {acc.loginName}
                                  </Text>
                                ) : null}
                                <StatusTag
                                  label={getDiscoveredSourceLabel(acc.source)}
                                  platform={layout.platform}
                                  theme={theme}
                                />
                              </View>

                              {acc.source === "git-global" ? (
                                <Text
                                  style={[
                                    styles.memberEmailText,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {acc.suggestedEmail}
                                </Text>
                              ) : null}

                              <View style={styles.badgeWrapRow}>
                                {discoveredBadges.map((badge) => (
                                  <StatusTag
                                    key={badge.key}
                                    icon={badge.icon}
                                    label={badge.label}
                                    tone={badge.tone}
                                    mono={badge.mono}
                                    platform={layout.platform}
                                    theme={theme}
                                  />
                                ))}
                              </View>
                            </View>

                            <View style={styles.memberActionsRow}>
                              {canBindToMember && effectiveBindMemberId ? (
                                <ActionButton
                                  label={
                                    isBusy
                                      ? t("settings.syncingHostAction")
                                      : t("settings.bindToMemberAction", {
                                          id: effectiveBindMemberId,
                                        })
                                  }
                                  icon="KeyRound"
                                  variant="secondary"
                                  compactSize
                                  disabled={syncingHostKey !== null}
                                  theme={theme}
                                  compactLayout={layout.compact}
                                  onPress={() =>
                                    void handleAttachHostAccountToMember(acc, effectiveBindMemberId)
                                  }
                                />
                              ) : null}
                              <ActionButton
                                label={
                                  isBusy ? t("settings.syncingHostAction") : newMemberActionLabel
                                }
                                icon="UserCheck"
                                variant={canBindToMember ? "outline" : "secondary"}
                                compactSize
                                disabled={syncingHostKey !== null}
                                theme={theme}
                                compactLayout={layout.compact}
                                onPress={() => void handleSyncSingleHostAccount(acc, false)}
                              />
                            </View>
                          </View>
                        );
                      })}
                    </View>,
                  );
                }
              }

              if (members.length === 0) {
                rosterRows.push(
                  <SettingsRow key="empty-roster" label={t("settings.emptyRoster")} />,
                );
              } else {
                // Hermes disables ES6BlockScoping by default; use .forEach so deferred JSX callbacks get per-iteration closure slots.
                members.forEach((member) => {
                  const isDeviceDefault = defaultMemberId === member.id;
                  const platformMetaBadges = buildMemberPlatformMetaBadges(member);
                  const credentialBadges = buildMemberCredentialBadges(
                    member.credentials,
                    member.gitProvider,
                  );
                  rosterRows.push(
                    <View key={member.id} style={styles.memberCardRow}>
                      <View style={styles.memberInfoCol}>
                        <View style={styles.memberTitleLine}>
                          <Text style={[styles.memberNameText, { color: theme.colors.foreground }]}>
                            {member.name}
                          </Text>
                          <Text
                            style={[
                              styles.memberHandleText,
                              {
                                color: theme.colors.foregroundMuted,
                                fontFamily: mono,
                              },
                            ]}
                          >
                            @{member.id}
                          </Text>
                          {isDeviceDefault ? (
                            <StatusTag
                              icon="Check"
                              label={t("settings.deviceDefaultBadge")}
                              tone="accent"
                              platform={layout.platform}
                              theme={theme}
                            />
                          ) : null}
                          {member.enabled === false ? (
                            <StatusTag
                              label={t("settings.disabledBadge")}
                              tone="warning"
                              platform={layout.platform}
                              theme={theme}
                            />
                          ) : null}
                        </View>

                        <Text
                          style={[styles.memberEmailText, { color: theme.colors.foregroundMuted }]}
                        >
                          {member.email}
                        </Text>

                        <View style={styles.badgeWrapRow}>
                          {(member.teams ?? []).map((teamSlug) => {
                            const teamColor = resolveIdentityForeground(
                              hashIdentityColor(`team:${teamSlug}`),
                              isDark,
                            );
                            return (
                              <View
                                key={`team-${teamSlug}`}
                                style={[
                                  styles.memberTeamBadge,
                                  {
                                    backgroundColor: theme.colors.surface2,
                                    borderColor: theme.colors.border,
                                  },
                                ]}
                              >
                                <Icon name="Users" size={11} color={teamColor} />
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.memberTeamBadgeText,
                                    { color: teamColor, fontFamily: mono },
                                  ]}
                                >
                                  {formatTeamWorkspaceLabel(teamSlug)}
                                </Text>
                              </View>
                            );
                          })}
                          {platformMetaBadges.map((badge) => (
                            <StatusTag
                              key={badge.key}
                              icon={badge.icon}
                              label={badge.label}
                              tone={badge.tone}
                              mono={badge.mono}
                              platform={layout.platform}
                              theme={theme}
                            />
                          ))}
                          {credentialBadges.map((badge) => (
                            <StatusTag
                              key={badge.key}
                              icon={badge.icon}
                              label={badge.label}
                              tone={badge.tone}
                              mono={badge.mono}
                              platform={layout.platform}
                              theme={theme}
                            />
                          ))}
                        </View>
                      </View>

                      <View style={styles.memberActionsRow}>
                        {!isDeviceDefault && member.enabled !== false ? (
                          <ActionButton
                            label={t("settings.setDefaultAction")}
                            variant="outline"
                            compactSize
                            theme={theme}
                            compactLayout={layout.compact}
                            onPress={() => setDefaultMemberId(member.id)}
                          />
                        ) : null}
                        <ActionButton
                          label={t("settings.editAction")}
                          icon="Pencil"
                          variant="secondary"
                          compactSize
                          theme={theme}
                          compactLayout={layout.compact}
                          onPress={() => handleOpenEditModal(member)}
                        />
                        <ActionButton
                          label={t("settings.removeAction")}
                          icon="Trash2"
                          variant="outline"
                          compactSize
                          theme={theme}
                          compactLayout={layout.compact}
                          onPress={() => setConfirmRemoveTarget(member)}
                        />
                      </View>
                    </View>,
                  );
                });
              }

              return rosterRows;
            })()}
          </SettingsCard>
        </SettingsSection>

        {/* 3. Guardrail Policies Section */}
        <SettingsSection title={t("settings.policiesSection")} info={t("settings.policiesInfo")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("settings.policyEnforceWorktree")}
              hint={t("settings.policyEnforceWorktreeHint")}
              value={effectivePolicies.enforceWorktreeOnCreate}
              disabled={!policiesEditable}
              onValueChange={(val) => void updatePolicy({ enforceWorktreeOnCreate: val })}
            />
            <SettingsSwitch
              label={t("settings.policyBlockUnclaimed")}
              hint={t("settings.policyBlockUnclaimedHint")}
              value={effectivePolicies.blockUnclaimedGitCommitPush}
              disabled={!policiesEditable}
              onValueChange={(val) => void updatePolicy({ blockUnclaimedGitCommitPush: val })}
            />
            <SettingsSwitch
              label={t("settings.policyAllowMain")}
              hint={t("settings.policyAllowMainHint")}
              value={effectivePolicies.allowSharedLocalCheckoutCommit}
              disabled={!policiesEditable}
              onValueChange={(val) => void updatePolicy({ allowSharedLocalCheckoutCommit: val })}
            />
            <SettingsSwitch
              label={t("settings.policyOfficeSharePresence")}
              hint={t("settings.policyOfficeSharePresenceHint")}
              error={botsSettings?.saveError ?? null}
              value={officeSharePresenceSummary}
              disabled={!officePrivacyEditable}
              onValueChange={(val) => void updateOfficeSharePresence(val)}
            />
            <ResponsiveSettingsRow
              testID="settings-web-base-url-row"
              label={t("settings.policyWebBaseUrl")}
              hint={t("settings.policyWebBaseUrlHint", {
                defaultUrl: DEFAULT_PLUGIN_WEB_BASE_URL,
              })}
              error={webBaseUrlError}
              compact={layout.compact}
              theme={theme}
            >
              <View style={[styles.budgetInputRow, styles.endpointInputRow]}>
                <TextInput
                  testID="settings-web-base-url-input"
                  value={webBaseUrlDraft}
                  onChangeText={(text) => {
                    setWebBaseUrlDraft(text);
                    if (webBaseUrlError) {
                      setWebBaseUrlError(null);
                    }
                  }}
                  editable={policiesEditable}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={t("settings.policyWebBaseUrlPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.endpointInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: webBaseUrlError
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  testID="settings-web-base-url-save-btn"
                  label={t("settings.saveBudgetAction")}
                  variant="secondary"
                  compactSize
                  disabled={!policiesEditable || settings.saving}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    void (async () => {
                      const trimmed = webBaseUrlDraft.trim();
                      const checked = validatePluginWebBaseUrl(trimmed);
                      if (!checked.ok) {
                        let message = t("settings.validationWebBaseUrlInvalid");
                        if (checked.error === "disallowed_protocol") {
                          message = t("settings.validationWebBaseUrlProtocol");
                        } else if (checked.error === "embedded_credentials") {
                          message = t("settings.validationWebBaseUrlCredentials");
                        } else if (checked.error === "query_or_hash") {
                          message = t("settings.validationWebBaseUrlQueryOrHash");
                        }
                        setWebBaseUrlError(message);
                        toast.error(message);
                        return;
                      }
                      setWebBaseUrlError(null);
                      const nextValue = trimmed ? checked.value : undefined;
                      const ok = await updatePolicy({ webBaseUrl: nextValue });
                      if (ok) {
                        setWebBaseUrlDraft(trimmed ? checked.value : "");
                      }
                    })();
                  }}
                />
              </View>
            </ResponsiveSettingsRow>
            <SettingsSwitch
              label={t("settings.policyTopologySync")}
              hint={
                settings.status === "ready" &&
                settings.values.topologySyncEnabled === undefined &&
                topologySyncDefaultEnabled
                  ? t("settings.policyTopologySyncDefaultOnHint")
                  : t("settings.policyTopologySyncHint")
              }
              value={
                settings.status === "ready"
                  ? (settings.values.topologySyncEnabled ?? topologySyncDefaultEnabled)
                  : false
              }
              disabled={!policiesEditable}
              onValueChange={(val) => void updatePolicy({ topologySyncEnabled: val })}
            />
            <ResponsiveSettingsRow
              testID="settings-topology-sync-paseo-url-row"
              label={t("settings.policyTopologySyncPaseoUrl")}
              hint={t("settings.policyTopologySyncPaseoUrlHint")}
              error={topologySyncPaseoUrlError}
              compact={layout.compact}
              theme={theme}
            >
              <View style={[styles.budgetInputRow, styles.endpointInputRow]}>
                <TextInput
                  testID="settings-topology-sync-paseo-url-input"
                  value={topologySyncPaseoUrlDraft}
                  onChangeText={(text) => {
                    setTopologySyncPaseoUrlDraft(text);
                    if (topologySyncPaseoUrlError) {
                      setTopologySyncPaseoUrlError(null);
                    }
                  }}
                  editable={policiesEditable}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={t("settings.policyTopologySyncPaseoUrlPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.endpointInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: topologySyncPaseoUrlError
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  testID="settings-topology-sync-paseo-url-save-btn"
                  label={t("settings.saveBudgetAction")}
                  variant="secondary"
                  compactSize
                  disabled={!policiesEditable || settings.saving}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    void (async () => {
                      const trimmed = topologySyncPaseoUrlDraft.trim();
                      const checked = validateTopologyPaseoUrl(trimmed);
                      if (!checked.ok) {
                        let message = t("settings.validationTopologySyncPaseoUrlInvalid");
                        if (checked.error === "disallowed_protocol") {
                          message = t("settings.validationTopologySyncPaseoUrlProtocol");
                        } else if (checked.error === "embedded_credentials") {
                          message = t("settings.validationTopologySyncPaseoUrlCredentials");
                        } else if (checked.error === "query_or_hash") {
                          message = t("settings.validationTopologySyncPaseoUrlQueryOrHash");
                        } else if (checked.error === "too_long") {
                          message = t("settings.validationTopologySyncPaseoUrlTooLong");
                        }
                        setTopologySyncPaseoUrlError(message);
                        toast.error(message);
                        return;
                      }
                      setTopologySyncPaseoUrlError(null);
                      const ok = await updatePolicy({ topologySyncPaseoUrl: checked.value });
                      if (ok) {
                        setTopologySyncPaseoUrlDraft(checked.value);
                      }
                    })();
                  }}
                />
              </View>
            </ResponsiveSettingsRow>
            <ResponsiveSettingsSelect
              label={t("settings.policyRetention")}
              hint={t("settings.policyRetentionHint")}
              value={String(effectivePolicies.retentionDays)}
              options={retentionOptions}
              disabled={!policiesEditable}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isFinite(parsed) && parsed >= 7) {
                  void updatePolicy({ retentionDays: parsed });
                }
              }}
            />
            <ResponsiveSettingsSelect
              label={t("settings.policyAuditRetention")}
              hint={t("settings.policyAuditRetentionHint")}
              value={String(auditRetentionDays)}
              options={auditRetentionOptions}
              disabled={!policiesEditable}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isFinite(parsed) && parsed >= 7) {
                  void updatePolicy({
                    auditRetentionDays: Math.max(parsed, effectivePolicies.retentionDays),
                  });
                }
              }}
            />
            <ResponsiveSettingsSelect
              label={t("settings.policyBotThreadTaskAutoArchive")}
              hint={t("settings.policyBotThreadTaskAutoArchiveHint")}
              value={String(effectiveTaskAutoArchiveHours)}
              options={taskAutoArchiveOptions}
              disabled={!policiesEditable}
              compact={layout.compact}
              theme={theme}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 720) {
                  void updatePolicy({ botThreadTaskAutoArchiveHours: parsed });
                }
              }}
            />
            <ResponsiveSettingsRow
              label={t("settings.policyDailyMemberBudget")}
              hint={t("settings.policyDailyMemberBudgetHint")}
              error={memberBudgetError}
              compact={layout.compact}
              theme={theme}
            >
              <View style={[styles.budgetInputRow, styles.endpointInputRow]}>
                <TextInput
                  editable={policiesEditable}
                  value={memberBudgetDraft}
                  onChangeText={(text) => {
                    setMemberBudgetDraft(text);
                    if (memberBudgetError) {
                      setMemberBudgetError(null);
                    }
                  }}
                  keyboardType="decimal-pad"
                  placeholder={t("settings.policyBudgetPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                    const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & {
                      isComposing?: boolean;
                    };
                    if (nativeEvt.isComposing || budgetImeComposingRef.current) return;
                    if (nativeEvt.key === "Enter") {
                      handleSaveBudgetField("dailyMemberBudgetUsd", memberBudgetDraft);
                    }
                  }}
                  onSubmitEditing={() => {
                    if (!budgetImeComposingRef.current) {
                      handleSaveBudgetField("dailyMemberBudgetUsd", memberBudgetDraft);
                    }
                  }}
                  {...(Platform.OS === "web"
                    ? ({
                        onCompositionStart: () => {
                          budgetImeComposingRef.current = true;
                        },
                        onCompositionEnd: () => {
                          budgetImeComposingRef.current = false;
                        },
                      } as object)
                    : {})}
                  style={[
                    styles.budgetInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: memberBudgetError
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  label={t("settings.saveBudgetAction")}
                  variant="secondary"
                  compactSize
                  disabled={!policiesEditable}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => handleSaveBudgetField("dailyMemberBudgetUsd", memberBudgetDraft)}
                />
              </View>
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.policyDailyWorkspaceBudget")}
              hint={t("settings.policyDailyWorkspaceBudgetHint")}
              error={workspaceBudgetError}
              compact={layout.compact}
              theme={theme}
            >
              <View style={[styles.budgetInputRow, styles.endpointInputRow]}>
                <TextInput
                  editable={policiesEditable}
                  value={workspaceBudgetDraft}
                  onChangeText={(text) => {
                    setWorkspaceBudgetDraft(text);
                    if (workspaceBudgetError) {
                      setWorkspaceBudgetError(null);
                    }
                  }}
                  keyboardType="decimal-pad"
                  placeholder={t("settings.policyBudgetPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                    const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & {
                      isComposing?: boolean;
                    };
                    if (nativeEvt.isComposing || budgetImeComposingRef.current) return;
                    if (nativeEvt.key === "Enter") {
                      handleSaveBudgetField("dailyWorkspaceBudgetUsd", workspaceBudgetDraft);
                    }
                  }}
                  onSubmitEditing={() => {
                    if (!budgetImeComposingRef.current) {
                      handleSaveBudgetField("dailyWorkspaceBudgetUsd", workspaceBudgetDraft);
                    }
                  }}
                  {...(Platform.OS === "web"
                    ? ({
                        onCompositionStart: () => {
                          budgetImeComposingRef.current = true;
                        },
                        onCompositionEnd: () => {
                          budgetImeComposingRef.current = false;
                        },
                      } as object)
                    : {})}
                  style={[
                    styles.budgetInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: workspaceBudgetError
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  label={t("settings.saveBudgetAction")}
                  variant="secondary"
                  compactSize
                  disabled={!policiesEditable}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() =>
                    handleSaveBudgetField("dailyWorkspaceBudgetUsd", workspaceBudgetDraft)
                  }
                />
              </View>
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.policyHostAdmins")}
              hint={
                effectiveHostAdminMemberIds.length === 0
                  ? t("settings.policyHostAdminsHintAll")
                  : t("settings.policyHostAdminsHintRestricted", {
                      count: enabledHostAdminCount,
                    })
              }
              error={hostAdminError}
              compact={layout.compact}
              theme={theme}
            >
              <View style={styles.overridesWrap}>
                {(() => {
                  const candidateIds = Array.from(
                    new Set([
                      ...members.filter((m) => m.enabled !== false).map((m) => m.id),
                      ...effectiveHostAdminMemberIds,
                    ]),
                  );
                  if (candidateIds.length === 0) return null;
                  return (
                    <View style={styles.teamChipsRow}>
                      {candidateIds.map((memberId) => {
                        const selected = effectiveHostAdminMemberIds.includes(memberId);
                        return (
                          <Pressable
                            key={memberId}
                            testID={`host-admin-chip-${memberId}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            disabled={!policiesEditable}
                            onPress={() => handleToggleHostAdmin(memberId)}
                            style={[
                              styles.teamChipBtn,
                              {
                                minHeight: layout.compact ? 32 : 26,
                                backgroundColor: selected
                                  ? theme.colors.surface2
                                  : theme.colors.surface0,
                                borderColor: selected ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            {selected ? (
                              <Icon name="Check" size={11} color={theme.colors.accent} />
                            ) : null}
                            <Text
                              style={[
                                styles.teamChipText,
                                {
                                  color: selected
                                    ? theme.colors.foreground
                                    : theme.colors.foregroundMuted,
                                  fontFamily: mono,
                                },
                              ]}
                            >
                              {`@${memberId}`}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  );
                })()}
                <View style={styles.customTeamInputRow}>
                  <TextInput
                    testID="host-admin-input"
                    editable={policiesEditable}
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={hostAdminDraft}
                    onChangeText={(text) => {
                      setHostAdminDraft(text);
                      if (hostAdminError) setHostAdminError(null);
                    }}
                    placeholder={t("settings.policyHostAdminsPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onSubmitEditing={handleAddHostAdmin}
                    style={[
                      styles.budgetInput,
                      styles.customTeamInputFlex,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: hostAdminError
                          ? theme.colors.statusDanger
                          : theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  <ActionButton
                    testID="host-admin-add-btn"
                    label={t("settings.addTeamAction")}
                    variant="secondary"
                    compactSize
                    disabled={!policiesEditable || !hostAdminDraft.trim()}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={handleAddHostAdmin}
                  />
                </View>
              </View>
            </ResponsiveSettingsRow>
            <ResponsiveSettingsRow
              label={t("settings.policyTeamHubGroups")}
              hint={t("settings.policyTeamHubGroupsHint")}
              compact={layout.compact}
              theme={theme}
            >
              {(() => {
                const knownTeams = Array.from(
                  new Set([
                    ...members.flatMap((m) =>
                      (m.teams ?? [])
                        .map((s) => normalizeTeamSlug(s))
                        .filter((s): s is string => typeof s === "string" && s.length > 0),
                    ),
                    ...Object.keys(effectiveTeamMetadata)
                      .map((s) => normalizeTeamSlug(s))
                      .filter((s): s is string => typeof s === "string" && s.length > 0),
                  ]),
                ).sort((a, b) => a.localeCompare(b));
                if (knownTeams.length === 0) {
                  return (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {t("settings.policyTeamHubGroupsEmpty")}
                    </Text>
                  );
                }
                return (
                  <View style={styles.overridesList}>
                    {knownTeams.map((slug) => {
                      const draftVal = hubGroupDrafts[slug] ?? "";
                      const errText = hubGroupErrors[slug] ?? null;
                      return (
                        <View key={slug} style={styles.overridesWrap}>
                          <View style={styles.customTeamInputRow}>
                            <Text
                              style={[
                                styles.teamChipText,
                                { color: theme.colors.foreground, fontFamily: mono, minWidth: 88 },
                              ]}
                            >
                              {formatTeamWorkspaceLabel(slug)}
                            </Text>
                            <TextInput
                              testID={`team-hub-group-input-${slug}`}
                              editable={policiesEditable}
                              keyboardType="number-pad"
                              value={draftVal}
                              onChangeText={(text) => {
                                setHubGroupDrafts((prev) => ({ ...prev, [slug]: text }));
                                if (hubGroupErrors[slug]) {
                                  setHubGroupErrors((prev) => ({ ...prev, [slug]: null }));
                                }
                              }}
                              placeholder={t("settings.policyTeamHubGroupPlaceholder")}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              onSubmitEditing={() => handleSaveTeamHubGroupId(slug, draftVal)}
                              style={[
                                styles.budgetInput,
                                styles.customTeamInputFlex,
                                {
                                  color: theme.colors.foreground,
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: errText
                                    ? theme.colors.statusDanger
                                    : theme.colors.border,
                                  fontFamily: mono,
                                },
                              ]}
                            />
                            <ActionButton
                              testID={`team-hub-group-save-${slug}`}
                              label={t("settings.saveBudgetAction")}
                              variant="secondary"
                              compactSize
                              disabled={!policiesEditable}
                              theme={theme}
                              compactLayout={layout.compact}
                              onPress={() => handleSaveTeamHubGroupId(slug, draftVal)}
                            />
                          </View>
                          {errText ? (
                            <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                              {errText}
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                );
              })()}
            </ResponsiveSettingsRow>
          </SettingsCard>
        </SettingsSection>

        {/* Section: Model Pricing (models.dev) */}
        <SettingsSection title={t("settings.modelsDevSectionTitle")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("settings.modelsDevEnabledLabel")}
              hint={t("settings.modelsDevEnabledDesc")}
              value={
                settings.status === "ready"
                  ? settings.values.modelsDevEnabled
                  : DEFAULT_TEAM_COLLAB_SETTINGS.modelsDevEnabled
              }
              disabled={!policiesEditable}
              onValueChange={(next) => void updatePolicy({ modelsDevEnabled: next })}
            />

            <ResponsiveSettingsRow
              label={t("settings.modelsDevEndpointLabel")}
              hint={
                modelsDevCachedCount !== null && modelsDevCachedCount > 0
                  ? `${t("settings.modelsDevEndpointDesc")} (${t("settings.modelsDevCacheStatus", { count: modelsDevCachedCount })})`
                  : `${t("settings.modelsDevEndpointDesc")} (${t("settings.modelsDevCacheEmpty")})`
              }
              compact={layout.compact}
              theme={theme}
            >
              <View style={[styles.budgetInputRow, styles.endpointInputRow]}>
                <TextInput
                  value={modelsDevEndpointDraft}
                  onChangeText={setModelsDevEndpointDraft}
                  editable={policiesEditable}
                  placeholder={DEFAULT_TEAM_COLLAB_SETTINGS.modelsDevEndpointUrl}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.endpointInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  label={t("settings.saveBudgetAction")}
                  variant="secondary"
                  compactSize
                  disabled={!policiesEditable}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    const candidate =
                      modelsDevEndpointDraft.trim() ||
                      DEFAULT_TEAM_COLLAB_SETTINGS.modelsDevEndpointUrl;
                    let validUrl = false;
                    try {
                      const parsed = new URL(candidate);
                      validUrl = parsed.protocol === "http:" || parsed.protocol === "https:";
                    } catch {
                      validUrl = false;
                    }
                    if (!validUrl) {
                      toast.error(t("settings.modelsDevEndpointInvalid"));
                      return;
                    }
                    void updatePolicy({ modelsDevEndpointUrl: candidate });
                  }}
                />
                <ActionButton
                  label={
                    modelsDevRefreshing
                      ? t("settings.modelsDevRefreshingAction")
                      : t("settings.modelsDevRefreshAction")
                  }
                  variant="outline"
                  compactSize
                  disabled={modelsDevRefreshing}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleRefreshModelsDev()}
                />
              </View>
            </ResponsiveSettingsRow>

            <ResponsiveSettingsRow
              label={t("settings.modelsDevOverridesLabel")}
              hint={t("settings.modelsDevOverridesDesc")}
              compact={layout.compact}
              theme={theme}
            >
              <View style={styles.overridesWrap}>
                <View style={styles.overrideInputRow}>
                  <TextInput
                    value={overridePatternDraft}
                    onChangeText={setOverridePatternDraft}
                    editable={policiesEditable}
                    placeholder={t("settings.modelsDevPatternPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.overridePatternInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  <TextInput
                    value={overrideInputDraft}
                    onChangeText={setOverrideInputDraft}
                    editable={policiesEditable}
                    keyboardType="decimal-pad"
                    placeholder={t("settings.modelsDevInputRatePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.overrideRateInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  <TextInput
                    value={overrideOutputDraft}
                    onChangeText={setOverrideOutputDraft}
                    editable={policiesEditable}
                    keyboardType="decimal-pad"
                    placeholder={t("settings.modelsDevOutputRatePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.overrideRateInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  <TextInput
                    value={overrideCacheDraft}
                    onChangeText={setOverrideCacheDraft}
                    editable={policiesEditable}
                    keyboardType="decimal-pad"
                    placeholder={t("settings.modelsDevCacheRatePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.overrideRateInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  <ActionButton
                    label={t("settings.modelsDevAddOverrideAction")}
                    variant="secondary"
                    compactSize
                    disabled={!policiesEditable}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleAddPriceOverride()}
                  />
                </View>

                {settings.status === "ready" &&
                (settings.values.modelsDevPriceOverrides?.length ?? 0) > 0 ? (
                  <View style={styles.overridesList}>
                    {settings.values.modelsDevPriceOverrides.map((ov) => (
                      <View
                        key={ov.pattern}
                        style={[
                          styles.overrideItemRow,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.overrideItemText,
                            { color: theme.colors.foreground, fontFamily: mono },
                          ]}
                        >
                          {ov.pattern} · ${ov.inputPerMillionUsd} /{" "}
                          {ov.cacheReadPerMillionUsd !== undefined
                            ? `$${ov.cacheReadPerMillionUsd}`
                            : "—"}{" "}
                          / ${ov.outputPerMillionUsd}
                        </Text>
                        <ActionButton
                          label={t("settings.modelsDevRemoveOverrideAction")}
                          variant="outline"
                          compactSize
                          disabled={!policiesEditable}
                          theme={theme}
                          compactLayout={layout.compact}
                          onPress={() => handleRemovePriceOverride(ov.pattern)}
                        />
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            </ResponsiveSettingsRow>
          </SettingsCard>
        </SettingsSection>
      </View>

      {/* Add / Edit Member Modal: Progressive Two-Step Form */}
      <Modal
        title={
          editingMember
            ? t("settings.modalEditTitle", { id: editingMember.id })
            : t("settings.modalAddTitle")
        }
        open={modalOpen}
        onOpenChange={(open) => {
          if (!savingMember) {
            setModalOpen(open);
          }
        }}
      >
        <Modal.Content
          style={{ backgroundColor: theme.colors.surface0 }}
          contentContainerStyle={styles.modalContent}
        >
          {/* Optional Top Quick-Fill Bar from Host Discovered Accounts */}
          {discoveredAccounts.length > 0 ? (
            <View
              style={[
                styles.quickFillBox,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.stepHeaderBlock}>
                <Text style={[styles.stepHeadingText, { color: theme.colors.foreground }]}>
                  {t("settings.modalQuickFillHeading")}
                </Text>
                <Text style={[styles.stepNoticeText, { color: theme.colors.foregroundMuted }]}>
                  {t("settings.quickAttachHint")}
                </Text>
              </View>

              <View style={styles.quickFillChipsRow}>
                {discoveredAccounts.map((acc) => {
                  const chipKey = `${acc.source}:${acc.loginName}`;
                  const accProvider: GitProviderKind = acc.gitProvider ?? "gitea";
                  const accNormalizedUrl = normalizeServerUrlForCompare(accProvider, acc.giteaUrl);
                  const accLowerUser = acc.giteaUsername?.trim().toLowerCase() ?? null;
                  const selected = form.platformCredentials.some((entry) => {
                    if (entry.discoveredChipKey === chipKey) {
                      return true;
                    }
                    if (
                      acc.source === "git-global" ||
                      entry.provider !== accProvider ||
                      !accNormalizedUrl ||
                      normalizeServerUrlForCompare(entry.provider, entry.serverUrl) !==
                        accNormalizedUrl
                    ) {
                      return false;
                    }
                    const entryLowerUser = entry.username.trim().toLowerCase();
                    if (accLowerUser && entryLowerUser) {
                      return entryLowerUser === accLowerUser;
                    }
                    return true;
                  });
                  const sourceLabel = getDiscoveredSourceLabel(acc.source);
                  const chipStatusTag =
                    acc.boundMemberId && acc.boundMemberId !== editingMember?.id
                      ? `${sourceLabel} · ${t("settings.quickChipBoundTo", { id: acc.boundMemberId })}`
                      : sourceLabel;
                  const chipLabel = `${formatAccountChipLabel(acc)} · ${chipStatusTag}`;
                  return (
                    <Pressable
                      key={chipKey}
                      accessibilityRole="button"
                      accessibilityLabel={chipLabel}
                      accessibilityState={{ selected }}
                      disabled={savingMember}
                      onPress={() => handleSelectDiscoveredInModal(acc)}
                      style={({ pressed }) => [
                        styles.quickFillChip,
                        {
                          minHeight: layout.compact ? 40 : 34,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                        pressed && { opacity: 0.78 },
                      ]}
                    >
                      <Icon
                        name={selected ? "Check" : "KeyRound"}
                        size={12}
                        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.quickFillChipText,
                          {
                            color: selected
                              ? theme.colors.foreground
                              : theme.colors.foregroundMuted,
                            fontFamily: mono,
                          },
                        ]}
                      >
                        {formatAccountChipLabel(acc)}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.quickFillSourceTag,
                          { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        {chipStatusTag}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Step 1: Universal Git Commit Author (3 required fields + Enable switch) */}
          <View
            style={[
              styles.stepSectionBox,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.stepHeaderBlock}>
              <Text style={[styles.stepHeadingText, { color: theme.colors.foreground }]}>
                {t("settings.step1Heading")}
              </Text>
              <Text style={[styles.stepNoticeText, { color: theme.colors.foregroundMuted }]}>
                {t("settings.step1Notice")}
              </Text>
            </View>

            <FormField
              label={t("settings.fieldId")}
              hint={editingMember ? undefined : t("settings.fieldIdHint")}
              theme={theme}
            >
              <TextInput
                editable={!editingMember && !savingMember}
                autoCapitalize="none"
                autoCorrect={false}
                value={form.id}
                onChangeText={(text) => setForm((prev) => ({ ...prev, id: text }))}
                placeholder={t("settings.fieldIdPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    color: theme.colors.foreground,
                    fontFamily: mono,
                    opacity: editingMember ? 0.6 : 1,
                  },
                ]}
              />
            </FormField>

            <View style={layout.compact ? styles.fieldStack : styles.twoColRow}>
              <View style={styles.colFlex}>
                <FormField label={t("settings.fieldName")} theme={theme}>
                  <TextInput
                    editable={!savingMember}
                    value={form.name}
                    onChangeText={(text) => setForm((prev) => ({ ...prev, name: text }))}
                    placeholder={t("settings.fieldNamePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </FormField>
              </View>

              <View style={styles.colFlex}>
                <FormField label={t("settings.fieldEmail")} theme={theme}>
                  <TextInput
                    editable={!savingMember}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="email-address"
                    value={form.email}
                    onChangeText={(text) => setForm((prev) => ({ ...prev, email: text }))}
                    placeholder={t("settings.fieldEmailPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </FormField>
              </View>
            </View>

            <FormField
              label={t("settings.fieldHubUserId")}
              hint={t("settings.fieldHubUserIdHint")}
              theme={theme}
            >
              <TextInput
                editable={!savingMember}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="number-pad"
                value={form.hubUserId}
                onChangeText={(text) => setForm((prev) => ({ ...prev, hubUserId: text }))}
                placeholder={t("settings.fieldHubUserIdPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    color: theme.colors.foreground,
                    fontFamily: mono,
                  },
                ]}
              />
            </FormField>

            <FormField
              label={t("settings.fieldTeams")}
              hint={t("settings.fieldTeamsHint")}
              theme={theme}
            >
              <View style={styles.teamChipsRow}>
                {Array.from(new Set([...PRESET_TEAM_SLUGS, ...form.teams])).map((slug) => {
                  const selected = form.teams.includes(slug);
                  const teamColor = resolveIdentityForeground(
                    hashIdentityColor(`team:${slug}`),
                    isDark,
                  );
                  return (
                    <Pressable
                      key={slug}
                      accessibilityRole="button"
                      accessibilityLabel={formatTeamWorkspaceLabel(slug)}
                      accessibilityState={{ selected }}
                      disabled={savingMember}
                      onPress={() => handleToggleTeamSlug(slug)}
                      style={({ pressed }) => [
                        styles.teamChipBtn,
                        {
                          minHeight: layout.compact ? 36 : 28,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                        pressed && { opacity: 0.78 },
                      ]}
                    >
                      {selected ? <Icon name="Check" size={11} color={teamColor} /> : null}
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.teamChipText,
                          {
                            color: selected ? teamColor : theme.colors.foregroundMuted,
                            fontFamily: mono,
                            fontWeight: selected ? "500" : "400",
                          },
                        ]}
                      >
                        {formatTeamWorkspaceLabel(slug)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={styles.customTeamInputRow}>
                <TextInput
                  editable={!savingMember}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={form.teamInput}
                  onChangeText={(text) => setForm((prev) => ({ ...prev, teamInput: text }))}
                  placeholder={t("settings.fieldTeamsPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                    const evt = e.nativeEvent as TextInputKeyPressEventData & {
                      isComposing?: boolean;
                    };
                    if (evt.isComposing || teamInputImeRef.current) return;
                    if (evt.key === "Enter") {
                      handleAddCustomTeam();
                    }
                  }}
                  onSubmitEditing={() => {
                    if (!teamInputImeRef.current) {
                      handleAddCustomTeam();
                    }
                  }}
                  {...(Platform.OS === "web"
                    ? ({
                        onCompositionStart: () => {
                          teamInputImeRef.current = true;
                        },
                        onCompositionEnd: () => {
                          teamInputImeRef.current = false;
                        },
                      } as object)
                    : {})}
                  style={[
                    styles.input,
                    styles.customTeamInputFlex,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      color: theme.colors.foreground,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  label={t("settings.addTeamAction")}
                  icon="Plus"
                  variant="secondary"
                  compactSize
                  disabled={savingMember || !form.teamInput.trim()}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleAddCustomTeam}
                />
              </View>
            </FormField>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.fieldEnabled")}
              accessibilityState={{ checked: form.enabled }}
              disabled={savingMember}
              onPress={() => setForm((prev) => ({ ...prev, enabled: !prev.enabled }))}
              style={[
                styles.toggleCardRow,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.toggleRowLabel, { color: theme.colors.foreground }]}>
                {t("settings.fieldEnabled")}
              </Text>
              <View
                style={[
                  styles.checkPill,
                  {
                    backgroundColor: form.enabled ? theme.colors.accent : theme.colors.surface2,
                    borderColor: form.enabled ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                {form.enabled ? (
                  <Icon
                    name="Check"
                    size={12}
                    color={pickReadableForeground(
                      theme.colors.accent,
                      theme.colors.accentForeground,
                    )}
                  />
                ) : null}
              </View>
            </Pressable>
          </View>

          {/* Step 2: Multi-Platform Remote Credentials (1 member -> N platform credentials) */}
          <View
            style={[
              styles.stepSectionBox,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.stepHeaderBlock}>
              <Text style={[styles.stepHeadingText, { color: theme.colors.foreground }]}>
                {t("settings.step2Heading")}
              </Text>
              <Text style={[styles.stepNoticeText, { color: theme.colors.foregroundMuted }]}>
                {t("settings.step2Notice")}
              </Text>
            </View>

            {form.platformCredentials.length === 0 ? (
              <View
                style={[
                  styles.authorOnlyBox,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.authorOnlyDesc, { color: theme.colors.foregroundMuted }]}>
                  {t("settings.authModeAuthorOnlyDesc")}
                </Text>
                {editingMemberHasAnyRemoteCreds ? (
                  <Text style={[styles.authorOnlyWarn, { color: theme.colors.statusWarning }]}>
                    {t("settings.authModeAuthorOnlyClearWarn")}
                  </Text>
                ) : null}
              </View>
            ) : (
              <View style={styles.credentialsListStack}>
                {form.platformCredentials.map((draft, index) => {
                  const providerLabel = getProviderChoiceLabel(draft.provider);
                  const hostSuffix =
                    draft.provider === "github" ? "github.com" : formatHostDomain(draft.serverUrl);
                  const cardTitleParts = [
                    t("settings.credentialCardTitle", { index: index + 1 }),
                    providerLabel,
                  ];
                  if (hostSuffix) {
                    cardTitleParts.push(hostSuffix);
                  }

                  const storedTokenPlaceholder = draft.storedTokenPreview
                    ? t("settings.secretKeepPlaceholder", {
                        preview: draft.storedTokenPreview,
                      })
                    : t("settings.secretNewPlaceholder");

                  const storedSshPlaceholder = draft.storedSshKeyPreview
                    ? t("settings.sshKeepPlaceholder", {
                        preview: draft.storedSshKeyPreview,
                      })
                    : t("settings.fieldSshKeyPlaceholder");

                  return (
                    <View
                      key={draft.localKey}
                      style={[
                        styles.credentialEntryCard,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={styles.credentialEntryHeader}>
                        <Text
                          numberOfLines={1}
                          style={[styles.credentialEntryTitle, { color: theme.colors.foreground }]}
                        >
                          {cardTitleParts.join(" · ")}
                        </Text>
                        <ActionButton
                          label={t("settings.removeCredentialAction")}
                          icon="Trash2"
                          variant="ghost"
                          compactSize
                          disabled={savingMember}
                          theme={theme}
                          compactLayout={layout.compact}
                          onPress={() => handleRemoveCredentialDraft(draft.localKey)}
                        />
                      </View>

                      {draft.useDiscoveredLogin ? (
                        <View
                          style={[
                            styles.teaBindNoticeBar,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.accent,
                            },
                          ]}
                        >
                          <View style={styles.teaBindNoticeLeft}>
                            <Icon name="KeyRound" size={14} color={theme.colors.accent} />
                            <Text
                              style={[styles.teaBindNoticeText, { color: theme.colors.foreground }]}
                            >
                              {t("settings.modalTeaBindNotice", {
                                loginName: draft.useDiscoveredLogin,
                                preview: draft.discoveredTokenPreview ?? t("settings.credUnset"),
                              })}
                            </Text>
                          </View>
                          <ActionButton
                            label={t("settings.modalTeaUnbindAction")}
                            variant="ghost"
                            compactSize
                            disabled={savingMember}
                            theme={theme}
                            compactLayout={layout.compact}
                            onPress={() =>
                              handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                                ...cur,
                                useDiscoveredLogin: null,
                                discoveredChipKey: null,
                                discoveredTokenPreview: null,
                              }))
                            }
                          />
                        </View>
                      ) : null}

                      <FormField label={t("settings.fieldGitProvider")} theme={theme}>
                        <View style={styles.gridStack}>
                          {GIT_PROVIDER_ROWS.map((row, rowIdx) => (
                            <View key={rowIdx} style={styles.gridRow}>
                              {row.map((provider) => {
                                const active = draft.provider === provider;
                                const label = getProviderChoiceLabel(provider);
                                return (
                                  <Pressable
                                    key={provider}
                                    accessibilityRole="button"
                                    accessibilityLabel={label}
                                    accessibilityState={{ selected: active }}
                                    disabled={savingMember}
                                    onPress={() =>
                                      handleUpdateCredentialDraft(draft.localKey, (cur) => {
                                        const providerChanged = provider !== cur.provider;
                                        let nextUrl = cur.serverUrl;
                                        if (provider === "github") {
                                          nextUrl = "";
                                        } else if (
                                          (!nextUrl || nextUrl === "https://github.com") &&
                                          detectedServerHint &&
                                          detectedServerHint.gitProvider === provider
                                        ) {
                                          nextUrl = detectedServerHint.serverUrl;
                                        } else if (nextUrl === "https://github.com") {
                                          nextUrl = "";
                                        }
                                        return {
                                          ...cur,
                                          provider,
                                          serverUrl: nextUrl,
                                          ...(providerChanged
                                            ? {
                                                useDiscoveredLogin: null,
                                                discoveredChipKey: null,
                                                discoveredTokenPreview: null,
                                              }
                                            : {}),
                                        };
                                      })
                                    }
                                    style={({ pressed }) => [
                                      styles.providerGridBtn,
                                      {
                                        minHeight: layout.compact ? 40 : 34,
                                        backgroundColor: active
                                          ? theme.colors.surface2
                                          : theme.colors.surface1,
                                        borderColor: active
                                          ? theme.colors.accent
                                          : theme.colors.border,
                                      },
                                      pressed && { opacity: 0.78 },
                                    ]}
                                  >
                                    <Text
                                      numberOfLines={1}
                                      style={[
                                        styles.modeGridBtnLabel,
                                        {
                                          color: active
                                            ? theme.colors.foreground
                                            : theme.colors.foregroundMuted,
                                          fontWeight: active ? "500" : "400",
                                        },
                                      ]}
                                    >
                                      {label}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          ))}
                        </View>
                      </FormField>

                      {draft.provider === "github" ? (
                        <View
                          style={[
                            styles.readonlyUrlNotice,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.readonlyUrlDomain,
                              { color: theme.colors.foreground, fontFamily: mono },
                            ]}
                          >
                            https://github.com
                          </Text>
                          <Text
                            style={[
                              styles.readonlyUrlHint,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {t("settings.githubFixedUrlNote")}
                          </Text>
                        </View>
                      ) : (
                        <FormField label={t("settings.fieldServerUrl")} theme={theme}>
                          <TextInput
                            editable={!savingMember}
                            autoCapitalize="none"
                            autoCorrect={false}
                            value={draft.serverUrl}
                            onChangeText={(text) =>
                              handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                                ...cur,
                                serverUrl: text,
                              }))
                            }
                            placeholder={getServerUrlPlaceholder(draft.provider)}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.input,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                                color: theme.colors.foreground,
                                fontFamily: mono,
                              },
                            ]}
                          />
                        </FormField>
                      )}

                      <FormField
                        label={t("settings.fieldGitUsername")}
                        hint={t("settings.fieldGitUsernameHint")}
                        theme={theme}
                      >
                        <TextInput
                          editable={!savingMember}
                          autoCapitalize="none"
                          autoCorrect={false}
                          value={draft.username}
                          onChangeText={(text) =>
                            handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                              ...cur,
                              username: text,
                            }))
                          }
                          placeholder={t("settings.fieldGitUsernamePlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            styles.input,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                              color: theme.colors.foreground,
                            },
                          ]}
                        />
                      </FormField>

                      <SecretFieldBlock
                        label={t("settings.fieldHttpToken")}
                        value={draft.token}
                        onChangeText={(text) =>
                          handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                            ...cur,
                            token: text,
                            clearToken: false,
                            useDiscoveredLogin: text.trim() ? null : cur.useDiscoveredLogin,
                          }))
                        }
                        hasStored={draft.hasStoredToken}
                        storedPlaceholder={storedTokenPlaceholder}
                        newPlaceholder={t("settings.secretNewPlaceholder")}
                        clearRequested={draft.clearToken}
                        onToggleClear={() =>
                          handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                            ...cur,
                            clearToken: !cur.clearToken,
                            token: "",
                            useDiscoveredLogin: null,
                          }))
                        }
                        clearLabel={t("settings.clearCredential")}
                        willClearLabel={t("settings.willClearBadge")}
                        secureTextEntry
                        disabled={savingMember}
                        platform={layout.platform}
                        theme={theme}
                      />

                      {discoveredSshKeys.length > 0 ? (
                        <View style={styles.fieldBlock}>
                          <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                            {t("settings.sshDiscoveredKeysLabel")}
                          </Text>
                          <View style={styles.quickFillChipsRow}>
                            {discoveredSshKeys.map((sshKey) => {
                              const normalizedChipKey = normalizeSshKeyPathForMatch(sshKey);
                              const normalizedInputKey = normalizeSshKeyPathForMatch(
                                draft.sshKeyPath,
                              );
                              const normalizedStoredKey = normalizeSshKeyPathForMatch(
                                draft.storedSshKeyPreview,
                              );
                              const activeNormalizedKey = normalizedInputKey || normalizedStoredKey;
                              const isSelectedKey =
                                !draft.clearSshKey &&
                                Boolean(normalizedChipKey) &&
                                activeNormalizedKey === normalizedChipKey;
                              return (
                                <Pressable
                                  key={sshKey}
                                  accessibilityRole="button"
                                  accessibilityLabel={sshKey}
                                  accessibilityState={{ selected: isSelectedKey }}
                                  disabled={savingMember}
                                  onPress={() =>
                                    handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                                      ...cur,
                                      sshKeyPath: sshKey,
                                      clearSshKey: false,
                                    }))
                                  }
                                  style={({ pressed }) => [
                                    styles.quickFillChip,
                                    {
                                      minHeight: layout.compact ? 40 : 32,
                                      backgroundColor: isSelectedKey
                                        ? theme.colors.surface2
                                        : theme.colors.surface1,
                                      borderColor: isSelectedKey
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                    pressed && { opacity: 0.78 },
                                  ]}
                                >
                                  <Icon
                                    name={isSelectedKey ? "Check" : "KeyRound"}
                                    size={12}
                                    color={
                                      isSelectedKey
                                        ? theme.colors.accent
                                        : theme.colors.foregroundMuted
                                    }
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.quickFillChipText,
                                      {
                                        color: isSelectedKey
                                          ? theme.colors.foreground
                                          : theme.colors.foregroundMuted,
                                        fontFamily: mono,
                                      },
                                    ]}
                                  >
                                    {sshKey}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      ) : null}

                      <SecretFieldBlock
                        label={t("settings.fieldSshKeyOptional")}
                        value={draft.sshKeyPath}
                        onChangeText={(text) =>
                          handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                            ...cur,
                            sshKeyPath: text,
                            clearSshKey: false,
                          }))
                        }
                        hasStored={draft.hasStoredSshKey}
                        storedPlaceholder={storedSshPlaceholder}
                        newPlaceholder={t("settings.fieldSshKeyPlaceholder")}
                        clearRequested={draft.clearSshKey}
                        onToggleClear={() =>
                          handleUpdateCredentialDraft(draft.localKey, (cur) => ({
                            ...cur,
                            clearSshKey: !cur.clearSshKey,
                            sshKeyPath: "",
                          }))
                        }
                        clearLabel={t("settings.clearCredential")}
                        willClearLabel={t("settings.willClearBadge")}
                        secureTextEntry={false}
                        disabled={savingMember}
                        platform={layout.platform}
                        theme={theme}
                      />
                    </View>
                  );
                })}
              </View>
            )}

            <View style={styles.addCredentialBtnRow}>
              <ActionButton
                label={t("settings.addPlatformCredentialAction")}
                icon="Plus"
                variant="outline"
                compactSize
                disabled={savingMember}
                theme={theme}
                compactLayout={layout.compact}
                onPress={handleAddCredentialDraft}
              />
            </View>
          </View>

          {formError ? (
            <View
              testID="member-modal-error"
              style={[
                styles.errorBanner,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>
                {formError}
              </Text>
            </View>
          ) : null}

          <View style={styles.modalActionsRow}>
            <ActionButton
              label={t("settings.cancelAction")}
              variant="secondary"
              disabled={savingMember}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setModalOpen(false)}
              style={styles.modalBtnFlex}
            />
            <ActionButton
              label={
                savingMember ? t("settings.savingMemberAction") : t("settings.saveMemberAction")
              }
              icon="Check"
              variant="primary"
              disabled={savingMember}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void handleSaveMember()}
              style={styles.modalBtnFlex}
            />
          </View>
        </Modal.Content>
      </Modal>

      {/* Destructive Member Removal Confirmation Modal */}
      <Modal
        title={
          confirmRemoveTarget
            ? t("settings.confirmRemoveTitle", { id: confirmRemoveTarget.id })
            : t("settings.removeAction")
        }
        open={confirmRemoveTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removingMember) {
            setConfirmRemoveTarget(null);
          }
        }}
      >
        <Modal.Content
          style={{ backgroundColor: theme.colors.surface0 }}
          contentContainerStyle={styles.modalContent}
        >
          {confirmRemoveTarget ? (
            <Text style={[styles.confirmBodyText, { color: theme.colors.foregroundMuted }]}>
              {t("settings.confirmRemoveDesc", {
                name: confirmRemoveTarget.name,
              })}
            </Text>
          ) : null}

          <View style={styles.modalActionsRow}>
            <ActionButton
              label={t("settings.cancelAction")}
              variant="secondary"
              disabled={removingMember}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setConfirmRemoveTarget(null)}
              style={styles.modalBtnFlex}
            />
            <ActionButton
              label={
                removingMember ? t("settings.removingAction") : t("settings.confirmRemoveAction")
              }
              icon="Trash2"
              variant="danger"
              disabled={removingMember}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void handleConfirmRemove()}
              style={styles.modalBtnFlex}
            />
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
});

const FormField = memo(function FormField({
  label,
  hint,
  theme,
  children,
}: {
  label: string;
  hint?: string;
  theme: PluginSurfaceProps["theme"];
  children: React.ReactNode;
}) {
  return (
    <View style={styles.fieldBlock}>
      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>{label}</Text>
      {children}
      {hint ? (
        <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>{hint}</Text>
      ) : null}
    </View>
  );
});

const SecretFieldBlock = memo(function SecretFieldBlock({
  label,
  value,
  onChangeText,
  hasStored,
  storedPlaceholder,
  newPlaceholder,
  clearRequested,
  onToggleClear,
  clearLabel,
  willClearLabel,
  secureTextEntry,
  disabled,
  platform,
  theme,
}: {
  label: string;
  value: string;
  onChangeText(next: string): void;
  hasStored: boolean;
  storedPlaceholder: string;
  newPlaceholder: string;
  clearRequested: boolean;
  onToggleClear(): void;
  clearLabel: string;
  willClearLabel: string;
  secureTextEntry: boolean;
  disabled: boolean;
  platform: PluginSurfaceProps["layout"]["platform"];
  theme: PluginSurfaceProps["theme"];
}) {
  let clearControlNode: React.ReactNode = null;
  if (hasStored) {
    if (clearRequested) {
      clearControlNode = (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={clearLabel}
          disabled={disabled}
          onPress={onToggleClear}
          style={styles.clearLinkWrap}
        >
          <StatusTag
            icon="Trash2"
            label={willClearLabel}
            tone="warning"
            platform={platform}
            theme={theme}
          />
        </Pressable>
      );
    } else {
      clearControlNode = (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={clearLabel}
          disabled={disabled}
          onPress={onToggleClear}
          style={styles.clearLinkWrap}
        >
          <Text style={[styles.clearActionText, { color: theme.colors.foregroundMuted }]}>
            {clearLabel}
          </Text>
        </Pressable>
      );
    }
  }

  return (
    <View style={styles.fieldBlock}>
      <View style={styles.secretHeaderRow}>
        <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>{label}</Text>
        {clearControlNode}
      </View>

      <TextInput
        editable={!disabled && !clearRequested}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={secureTextEntry}
        value={value}
        onChangeText={onChangeText}
        placeholder={hasStored ? storedPlaceholder : newPlaceholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={[
          styles.input,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
            color: theme.colors.foreground,
            opacity: clearRequested ? 0.5 : 1,
          },
        ]}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  settingsContainer: {
    width: "100%",
    gap: 24,
    paddingBottom: 24,
  },
  settingsContainerDesktop: {
    maxWidth: 840,
    alignSelf: "center",
  },
  loadingWrap: {
    paddingVertical: 24,
    alignItems: "center",
  },
  loadingText: {
    fontSize: 13,
  },
  notifyMembersBlock: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  notifyChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  notifyEmptyText: {
    fontSize: 12,
    lineHeight: 18,
  },
  notifyPausedText: {
    fontSize: 12,
    lineHeight: 18,
  },
  discoveredContainer: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  bindTargetBlock: {
    gap: 8,
  },
  discoveredSectionHeading: {
    fontSize: 12,
    fontWeight: "500",
  },
  discoveredRow: {
    paddingVertical: 12,
    gap: 12,
  },
  quickFillBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  quickFillChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  quickFillChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  quickFillChipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  quickFillSourceTag: {
    fontSize: 11,
    fontWeight: "400",
  },
  teaBindNoticeBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  teaBindNoticeLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  teaBindNoticeText: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1,
  },
  memberCardRow: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 12,
  },
  memberInfoCol: {
    gap: 8,
  },
  memberTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  memberNameText: {
    fontSize: 14,
    fontWeight: "400",
  },
  memberHandleText: {
    fontSize: 12,
  },
  memberEmailText: {
    fontSize: 12,
  },
  badgeWrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  memberActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  modalContent: {
    padding: 20,
    gap: 16,
  },
  errorBanner: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
  },
  errorBannerText: {
    fontSize: 12,
    lineHeight: 18,
  },
  stepSectionBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  stepHeaderBlock: {
    gap: 4,
  },
  stepHeadingText: {
    fontSize: 13,
    fontWeight: "500",
  },
  stepNoticeText: {
    fontSize: 12,
    lineHeight: 18,
  },
  gridStack: {
    gap: 8,
  },
  gridRow: {
    flexDirection: "row",
    gap: 8,
  },
  modeGridBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  providerGridBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  modeGridBtnLabel: {
    fontSize: 12,
  },
  authorOnlyBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  authorOnlyDesc: {
    fontSize: 12,
    lineHeight: 18,
  },
  authorOnlyWarn: {
    fontSize: 12,
    lineHeight: 18,
  },
  credentialsListStack: {
    gap: 12,
  },
  credentialEntryCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 12,
  },
  credentialEntryHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  credentialEntryTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  addCredentialBtnRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  readonlyUrlNotice: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 4,
  },
  readonlyUrlDomain: {
    fontSize: 13,
  },
  readonlyUrlHint: {
    fontSize: 12,
  },
  fieldStack: {
    gap: 12,
  },
  twoColRow: {
    flexDirection: "row",
    gap: 12,
  },
  colFlex: {
    flex: 1,
    minWidth: 0,
  },
  fieldBlock: {
    gap: 8,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  fieldHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  input: {
    minHeight: 40,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
  },
  toggleCardRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  toggleRowLabel: {
    fontSize: 13,
    fontWeight: "400",
  },
  checkPill: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  secretHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  clearLinkWrap: {
    paddingVertical: 2,
  },
  clearActionText: {
    fontSize: 12,
    fontWeight: "500",
  },
  confirmBodyText: {
    fontSize: 13,
    lineHeight: 20,
  },
  modalActionsRow: {
    flexDirection: "row",
    gap: 12,
    paddingTop: 4,
  },
  modalBtnFlex: {
    flex: 1,
  },
  budgetInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    maxWidth: "100%",
  },
  budgetInput: {
    width: 112,
    minHeight: 32,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
    fontSize: 13,
    textAlign: "right",
  },
  memberTeamBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  memberTeamBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  teamChipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  teamChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
  },
  teamChipText: {
    fontSize: 12,
  },
  customTeamInputRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    maxWidth: "100%",
  },
  customTeamInputFlex: {
    flex: 1,
    minWidth: 120,
    maxWidth: "100%",
  },
  endpointInputRow: {
    flexWrap: "wrap",
    minWidth: 0,
    maxWidth: "100%",
  },
  endpointInput: {
    minWidth: 160,
    maxWidth: "100%",
    flex: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 12,
  },
  overridesWrap: {
    gap: 8,
    flex: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  overrideInputRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    maxWidth: "100%",
  },
  overridePatternInput: {
    minWidth: 100,
    maxWidth: "100%",
    flex: 1.5,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 12,
  },
  overrideRateInput: {
    width: 82,
    maxWidth: "100%",
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 12,
  },
  overridesList: {
    gap: 6,
  },
  overrideItemRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  overrideItemText: {
    flex: 1,
    fontSize: 11,
  },
});
