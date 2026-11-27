import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  MEMBER_ID_PATTERN,
  SYSTEM_BOT_MEMBER_ID,
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabRosterStatusRpc,
  teamCollabSettings,
  teamCollabSyncHostAccountsRpc,
  type DetectedServerHint,
  type DiscoveredHostAccount,
  type GitProviderKind,
  type MemberCredentialsInput,
  type MemberCredentialStatus,
  type PlatformCredentialInput,
  type RosterMemberStatus,
  type TeamCollabPolicies,
  type TeamCollabSettings,
} from "../shared/contracts.js";
import { messages } from "./messages.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { useDefaultMemberId, useSidebarPreferences } from "./web.js";
import { notifyRosterUpdated, useRosterRefreshVersion } from "./workspace-store.js";

const NONE_DEVICE_MEMBER = "__none__" as const;
const PRESET_RETENTION_DAYS: readonly number[] = [30, 90, 180, 365];
const GIT_PROVIDER_ROWS: readonly (readonly [GitProviderKind, GitProviderKind])[] = [
  ["gitea", "gitlab"],
  ["github", "generic"],
];
const PROVIDER_ADD_ORDER: readonly GitProviderKind[] = ["gitea", "github", "gitlab", "generic"];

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
  enabled: boolean;
  platformCredentials: PlatformCredentialDraft[];
}

const EMPTY_MEMBER_FORM: MemberFormState = {
  id: "",
  name: "",
  email: "",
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
};

export const TeamCollabSettingsScreen = memo(function TeamCollabSettingsScreen({
  theme,
  layout,
  onOpenUsage,
}: TeamCollabSettingsScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();

  const getDiscoveredSourceLabel = useCallback(
    (source: DiscoveredHostAccount["source"]): string => {
      switch (source) {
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
  const queryRoster = useRpc(teamCollabRosterStatusRpc);
  const syncHostAccounts = useRpc(teamCollabSyncHostAccountsRpc);
  const upsertMember = useRpc(teamCollabMemberUpsertRpc);
  const removeMember = useRpc(teamCollabMemberRemoveRpc);

  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs, updateSidebarPrefs] = useSidebarPreferences();
  const rosterRefreshVersion = useRosterRefreshVersion();

  const [members, setMembers] = useState<RosterMemberStatus[]>([]);
  const [discoveredAccounts, setDiscoveredAccounts] = useState<DiscoveredHostAccount[]>([]);
  const [discoveredSshKeys, setDiscoveredSshKeys] = useState<string[]>([]);
  const [detectedServerHint, setDetectedServerHint] = useState<DetectedServerHint | null>(null);
  const [syncingHostKey, setSyncingHostKey] = useState<OptionalSyncKey>(null);
  const [rpcPolicies, setRpcPolicies] = useState<TeamCollabPolicies>({
    enforceWorktreeOnCreate: DEFAULT_TEAM_COLLAB_SETTINGS.enforceWorktreeOnCreate,
    blockUnclaimedGitCommitPush: DEFAULT_TEAM_COLLAB_SETTINGS.blockUnclaimedGitCommitPush,
    allowSharedLocalCheckoutCommit: DEFAULT_TEAM_COLLAB_SETTINGS.allowSharedLocalCheckoutCommit,
    retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
  });
  const [loadingRoster, setLoadingRoster] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<RosterMemberStatus | null>(null);
  const [form, setForm] = useState<MemberFormState>(EMPTY_MEMBER_FORM);
  const [formError, setFormError] = useState<OptionalErrorText>(null);
  const [savingMember, setSavingMember] = useState(false);

  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<RosterMemberStatus | null>(null);
  const [removingMember, setRemovingMember] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void queryRoster({})
      .then((res) => {
        if (cancelled) return;
        setMembers(res.members);
        setRpcPolicies(res.policies);
        setDiscoveredAccounts(res.discoveredAccounts ?? []);
        setDiscoveredSshKeys(res.discoveredSshKeys ?? []);
        setDetectedServerHint(res.detectedServerHint ?? null);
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

  const effectivePolicies: TeamCollabPolicies = useMemo(() => {
    if (settings.status === "ready") {
      return {
        enforceWorktreeOnCreate: settings.values.enforceWorktreeOnCreate,
        blockUnclaimedGitCommitPush: settings.values.blockUnclaimedGitCommitPush,
        allowSharedLocalCheckoutCommit: settings.values.allowSharedLocalCheckoutCommit,
        retentionDays: settings.values.retentionDays,
      };
    }
    return rpcPolicies;
  }, [rpcPolicies, settings]);

  const updatePolicy = useCallback(
    async (patch: Partial<Omit<TeamCollabSettings, "members">>) => {
      if (settings.status !== "ready" || settings.saving) {
        return;
      }
      const nextValues: TeamCollabSettings = {
        ...settings.values,
        ...patch,
      };
      const saved = await settings.save(nextValues, settings.revision);
      if (saved) {
        notifyRosterUpdated();
        toast.show(t("settings.toastPolicySaved"), { variant: "success" });
      } else if (settings.saveError) {
        toast.error(t("settings.toastSaveFailed", { error: settings.saveError }));
      }
    },
    [settings, t, toast],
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

  const titleLineOptions: readonly SegmentedOption<"1" | "2" | "3">[] = useMemo(
    () => [
      { value: "1", label: t("settings.sidebarTitleLines1") },
      { value: "2", label: t("settings.sidebarTitleLines2") },
      { value: "3", label: t("settings.sidebarTitleLines3") },
    ],
    [t],
  );

  const handleOpenAddModal = useCallback(() => {
    setEditingMember(null);
    setForm({
      ...EMPTY_MEMBER_FORM,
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

    setEditingMember(member);
    setForm({
      id: member.id,
      name: member.name,
      email: member.email,
      enabled: member.enabled !== false,
      platformCredentials: drafts,
    });
    setFormError(null);
    setModalOpen(true);
  }, []);

  const handleSyncAllHostAccounts = useCallback(async () => {
    if (syncingHostKey !== null) return;
    setSyncingHostKey("__all__");
    try {
      const res = await syncHostAccounts({
        overwriteExistingCredentials: false,
      });
      setMembers(res.members);
      setDiscoveredAccounts(res.discoveredAccounts);
      if (!defaultMemberId && res.importedIds.length > 0) {
        setDefaultMemberId(res.importedIds[0]);
      }
      notifyRosterUpdated();
      if (res.importedIds.length > 0) {
        toast.show(t("settings.toastHostSynced", { count: res.importedIds.length }), {
          variant: "success",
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

  const handleSyncSingleHostAccount = useCallback(
    async (acc: DiscoveredHostAccount, overwriteExistingCredentials: boolean) => {
      if (syncingHostKey !== null) return;
      const syncKey = `${acc.source}:${acc.loginName}`;
      setSyncingHostKey(syncKey);
      try {
        const res = await syncHostAccounts({
          loginNames: [syncKey],
          overwriteExistingCredentials,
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
    const trimmedId = (editingMember ? editingMember.id : form.id).trim();
    const trimmedName = form.name.trim();
    const trimmedEmail = form.email.trim();

    if (!MEMBER_ID_PATTERN.test(trimmedId)) {
      setFormError(t("settings.validationIdInvalid"));
      return;
    }
    if (trimmedId === SYSTEM_BOT_MEMBER_ID) {
      setFormError(t("settings.validationIdReserved"));
      return;
    }
    if (!trimmedName) {
      setFormError(t("settings.validationNameRequired"));
      return;
    }
    if (trimmedEmail.length < 3 || !trimmedEmail.includes("@") || /\s/.test(trimmedEmail)) {
      setFormError(t("settings.validationEmailInvalid"));
      return;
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
          setFormError(t("settings.validationServerUrlInvalid"));
          return;
        }
      }

      const willHaveToken =
        !draft.clearToken &&
        Boolean(draft.token.trim() || draft.useDiscoveredLogin || draft.hasStoredToken);
      const willHaveSsh =
        !draft.clearSshKey &&
        Boolean(draft.sshKeyPath.trim() || draft.useDiscoveredLogin || draft.hasStoredSshKey);
      if (!willHaveToken && !willHaveSsh) {
        setFormError(t("settings.validationCredentialEmpty"));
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
          gitProvider: primaryDraft?.provider,
          gitUsername: primaryDraft?.username.trim() || undefined,
          giteaUsername: firstNonGithub?.username.trim() || undefined,
          githubUsername: firstGithub?.username.trim() || undefined,
          enabled: form.enabled,
        },
        credentials,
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
      await removeMember({ memberId: targetId });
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
  const policiesEditable = settings.status === "ready" && !settings.saving;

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
      {/* 1. Device Identity Section */}
      <SettingsSection title={t("settings.deviceSection")} info={t("settings.deviceInfo")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.deviceMemberLabel")}
            hint={
              layout.platform === "web"
                ? t("settings.deviceHintWeb")
                : t("settings.deviceHintNative")
            }
            value={defaultMemberId ?? NONE_DEVICE_MEMBER}
            options={deviceSelectOptions}
            onValueChange={(next) => setDefaultMemberId(next === NONE_DEVICE_MEMBER ? null : next)}
          />
          <SettingsAction
            label={t("settings.openUsageLabel")}
            hint={t("settings.openUsageHint")}
            actionLabel={t("settings.openUsageAction")}
            onPress={onOpenUsage}
          />
        </SettingsCard>
      </SettingsSection>

      {/* 1b. Sidebar View Preferences Section */}
      <SettingsSection title={t("settings.sidebarSection")} info={t("settings.sidebarSectionInfo")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.sidebarEnableGuideLabel")}
            hint={t("settings.sidebarEnableGuideHint")}
          />
          <SettingsRow
            label={t("settings.sidebarTitleLinesLabel")}
            hint={t("settings.sidebarTitleLinesHint")}
          >
            <SegmentedTabs<"1" | "2" | "3">
              options={titleLineOptions}
              value={String(sidebarPrefs.titleLines) as "1" | "2" | "3"}
              onChange={(val) => updateSidebarPrefs({ titleLines: Number(val) as 1 | 2 | 3 })}
              theme={theme}
              compactLayout={layout.compact}
            />
          </SettingsRow>
          <SettingsSwitch
            label={t("settings.sidebarStickyHeadersLabel")}
            hint={t("settings.sidebarStickyHeadersHint")}
            value={sidebarPrefs.stickyHeaders}
            onValueChange={(val) => updateSidebarPrefs({ stickyHeaders: val })}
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

      {/* 2. Team Roster & Masked Credentials Section */}
      <SettingsSection title={t("settings.rosterSection")} info={t("settings.rosterInfo")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.addMemberLabel")}
            hint={t("settings.addMemberHint")}
            actionLabel={t("settings.addMemberAction")}
            onPress={handleOpenAddModal}
          />
          <SettingsAction
            label={t("settings.syncHostLabel")}
            hint={t("settings.syncHostHint")}
            actionLabel={
              syncingHostKey === "__all__"
                ? t("settings.syncingHostAction")
                : t("settings.syncHostAction")
            }
            disabled={syncingHostKey !== null}
            onPress={() => void handleSyncAllHostAccounts()}
          />

          {discoveredAccounts.length > 0 ? (
            <View
              style={[
                styles.discoveredContainer,
                {
                  borderTopColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={[styles.discoveredSectionHeading, { color: theme.colors.foregroundMuted }]}
              >
                {t("settings.discoveredHeading")}
              </Text>
              {discoveredAccounts.map((acc, idx) => {
                const isBusy = syncingHostKey === `${acc.source}:${acc.loginName}`;
                const canResyncCredentials =
                  acc.alreadyInRoster &&
                  (acc.source !== "git-global" || acc.hasToken || acc.hasSshKey);
                let discoveredActionNode: React.ReactNode = null;
                if (!acc.alreadyInRoster) {
                  const importLabel = isBusy
                    ? t("settings.syncingHostAction")
                    : t("settings.importAsMemberAction");
                  discoveredActionNode = (
                    <ActionButton
                      label={importLabel}
                      icon="UserCheck"
                      variant="secondary"
                      compactSize
                      disabled={syncingHostKey !== null}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => void handleSyncSingleHostAccount(acc, false)}
                    />
                  );
                } else if (canResyncCredentials) {
                  const resyncLabel = isBusy
                    ? t("settings.syncingHostAction")
                    : t("settings.resyncCredentialsAction");
                  discoveredActionNode = (
                    <ActionButton
                      label={resyncLabel}
                      icon="KeyRound"
                      variant="outline"
                      compactSize
                      disabled={syncingHostKey !== null}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => void handleSyncSingleHostAccount(acc, true)}
                    />
                  );
                }

                const discoveredBadges = buildDiscoveredAccountCredentialBadges(acc);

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
                        <Text style={[styles.memberNameText, { color: theme.colors.foreground }]}>
                          {acc.suggestedName}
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
                          {acc.loginName} · @{acc.suggestedId}
                        </Text>
                        <StatusTag
                          label={getDiscoveredSourceLabel(acc.source)}
                          platform={layout.platform}
                          theme={theme}
                        />
                        <StatusTag
                          icon={acc.alreadyInRoster ? "Check" : undefined}
                          label={
                            acc.alreadyInRoster
                              ? t("settings.discoveredInRosterBadge")
                              : t("settings.discoveredUnimportedBadge")
                          }
                          tone={acc.alreadyInRoster ? "success" : "neutral"}
                          platform={layout.platform}
                          theme={theme}
                        />
                      </View>

                      <Text
                        style={[styles.memberEmailText, { color: theme.colors.foregroundMuted }]}
                      >
                        {acc.suggestedEmail}
                      </Text>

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

                    {discoveredActionNode ? (
                      <View style={styles.memberActionsRow}>{discoveredActionNode}</View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {members.length === 0 ? (
            <SettingsRow label={t("settings.emptyRoster")} />
          ) : (
            members.map((member) => {
              const isDeviceDefault = defaultMemberId === member.id;
              const platformMetaBadges = buildMemberPlatformMetaBadges(member);
              const credentialBadges = buildMemberCredentialBadges(
                member.credentials,
                member.gitProvider,
              );
              return (
                <View
                  key={member.id}
                  style={[styles.memberCardRow, { borderTopColor: theme.colors.border }]}
                >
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

                    <Text style={[styles.memberEmailText, { color: theme.colors.foregroundMuted }]}>
                      {member.email}
                    </Text>

                    <View style={styles.badgeWrapRow}>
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
                </View>
              );
            })
          )}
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
          <SettingsSelect
            label={t("settings.policyRetention")}
            hint={t("settings.policyRetentionHint")}
            value={String(effectivePolicies.retentionDays)}
            options={retentionOptions}
            disabled={!policiesEditable}
            onValueChange={(val) => {
              const parsed = Number.parseInt(val, 10);
              if (Number.isFinite(parsed) && parsed >= 7) {
                void updatePolicy({ retentionDays: parsed });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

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
          {formError ? (
            <View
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
                  const chipLabel = `${formatAccountChipLabel(acc)} · ${sourceLabel}`;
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
                        {sourceLabel}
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
                  <Icon name="Check" size={12} color={theme.colors.accentForeground} />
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
  loadingWrap: {
    paddingVertical: 24,
    alignItems: "center",
  },
  loadingText: {
    fontSize: 13,
  },
  discoveredContainer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 12,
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
    borderTopWidth: StyleSheet.hairlineWidth,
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
});
