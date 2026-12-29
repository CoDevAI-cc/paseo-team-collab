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
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { openWorkspaceWithHistory } from "./host-registry.js";
import { SYSTEM_BOT_MEMBER_ID } from "../shared/contracts.js";
import {
  isDarkSurface,
  resolveHostIdentityColor,
  resolveMemberIdentityColor,
  resolveMergedStatusColor,
} from "../shared/identity-palette.js";
import {
  matchesSidebarSearch,
  sortSidebarItems,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useAggregatedSidebarWorkspaces } from "./remote-workspaces.js";
import {
  ActionButton,
  InteractiveLinkChip,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  WorkspaceLabelPill,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { useDefaultMemberId } from "./web.js";

type LinksScopeMode = "linked" | "all";

function hasAnyWorkspaceLinks(item: SidebarWorkspaceItem): boolean {
  if (item.changeRequest) return true;
  if (item.linkedIssues && item.linkedIssues.length > 0) return true;
  if (item.servicePorts && item.servicePorts.length > 0) return true;
  return false;
}

export function matchesWorkspaceLinkSearch(item: SidebarWorkspaceItem, rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return true;
  }

  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (matchesSidebarSearch(item, token)) {
      continue;
    }
    const barePort = token.startsWith(":") ? token.slice(1) : token;
    let matchedPort = false;
    for (const svc of item.servicePorts ?? []) {
      const portStr = String(svc.port);
      if (
        portStr.includes(barePort) ||
        `:${portStr}`.includes(token) ||
        svc.scriptName.toLowerCase().includes(token) ||
        (svc.proxyUrl && svc.proxyUrl.toLowerCase().includes(token))
      ) {
        matchedPort = true;
        break;
      }
    }
    if (!matchedPort) {
      return false;
    }
  }

  return true;
}

export const PrLinksScreen = memo(function PrLinksScreen({
  theme,
  layout,
  params,
  navigation,
}: PluginScreenProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);
  const [actingMemberId] = useDefaultMemberId();

  const { items, labelColorsByHost, connectedHostCount } = useAggregatedSidebarWorkspaces(
    30_000,
    actingMemberId,
  );

  const [query, setQuery] = useState<string>(() => params?.q ?? "");
  const [scope, setScope] = useState<LinksScopeMode>("linked");
  const composingRef = useRef(false);

  useEffect(() => {
    if (typeof params?.q === "string" && params.q.trim().length > 0) {
      setQuery(params.q);
    }
  }, [params?.q]);

  const supportsWorkspaceBrowser = Boolean(navigation?.openBrowser);

  const handleOpenExternalSafe = useCallback(
    (url: string) => {
      void openExternalUrl(url).catch(() => {
        toast.error(t("handoff.toastOpenLinkFailed"));
      });
    },
    [t, toast],
  );

  const handleOpenInWorkspaceBrowser = useCallback(
    (item: SidebarWorkspaceItem, url: string) => {
      const openBrowserFn = navigation?.openBrowser;
      if (!openBrowserFn) {
        handleOpenExternalSafe(url);
        return;
      }
      try {
        openBrowserFn({
          url,
          workspaceId: item.workspaceId,
          serverId: item.hostId,
        });
      } catch {
        handleOpenExternalSafe(url);
      }
    },
    [handleOpenExternalSafe, navigation?.openBrowser],
  );

  const handleOpenWorkspace = useCallback(
    (item: SidebarWorkspaceItem) => {
      openWorkspaceWithHistory(navigation, {
        workspaceId: item.workspaceId,
        serverId: item.hostId,
        label: item.title,
      });
    },
    [navigation],
  );

  const handleSearchKeyPress = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = event.nativeEvent as TextInputKeyPressEventData & {
        isComposing?: boolean;
      };
      if (nativeEvt.isComposing || composingRef.current) {
        return;
      }
      if (nativeEvt.key === "Escape" && query.length > 0) {
        setQuery("");
      }
    },
    [query.length],
  );

  const scopeOptions: readonly SegmentedOption<LinksScopeMode>[] = useMemo(
    () => [
      { value: "linked", label: t("prLinks.scopeLinkedOnly") },
      { value: "all", label: t("prLinks.scopeAllWorkspaces") },
    ],
    [t],
  );

  const matchedItems = useMemo(() => {
    const hasQuery = query.trim().length > 0;
    const filtered = items.filter((item) => {
      if (!hasQuery && scope === "linked" && !hasAnyWorkspaceLinks(item)) {
        return false;
      }
      return matchesWorkspaceLinkSearch(item, query);
    });
    return sortSidebarItems(filtered, "recent");
  }, [items, query, scope]);

  const hasQuery = query.trim().length > 0;

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      {/* Top Header & Search Controls */}
      <View
        style={[
          styles.headerPanel,
          {
            backgroundColor: theme.colors.surface0,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.titleBlock}>
          <Text style={[styles.titleText, { color: theme.colors.foreground }]}>
            {t("prLinks.title")}
          </Text>
          <Text style={[styles.subtitleText, { color: theme.colors.foregroundMuted }]}>
            {t("prLinks.subtitle")}
          </Text>
        </View>

        <View style={styles.controlsRow}>
          <View
            testID="pr-links-search-shell"
            style={[
              styles.searchInputShell,
              {
                minHeight: layout.compact ? 44 : 34,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t("prLinks.searchPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus={layout.platform === "web"}
              onKeyPress={handleSearchKeyPress}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      composingRef.current = true;
                    },
                    onCompositionEnd: () => {
                      composingRef.current = false;
                    },
                  } as object)
                : {})}
              style={[styles.searchInput, { color: theme.colors.foreground }]}
            />
            {query.length > 0 ? (
              <Pressable
                testID="pr-links-clear-search"
                accessibilityRole="button"
                accessibilityLabel={t("prLinks.clearSearch")}
                hitSlop={layout.compact ? 4 : 10}
                onPress={() => setQuery("")}
                style={({ pressed }) => [
                  styles.clearBtn,
                  layout.compact && styles.clearBtnCompact,
                  pressed && styles.pressedDim,
                ]}
              >
                <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          <View style={styles.scopeBarRight}>
            <SegmentedTabs<LinksScopeMode>
              options={scopeOptions}
              value={scope}
              onChange={setScope}
              theme={theme}
              compactLayout={layout.compact}
            />
            <Text
              style={[
                styles.resultCountText,
                { color: theme.colors.foregroundMuted, fontFamily: mono },
              ]}
            >
              {t("prLinks.resultCount", { count: matchedItems.length })}
            </Text>
          </View>
        </View>
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={styles.listScroll}
        contentContainerStyle={styles.listContent}
      >
        {matchedItems.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
              {hasQuery ? t("prLinks.emptySearchTitle") : t("prLinks.emptyLinkedTitle")}
            </Text>
            <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
              {hasQuery ? t("prLinks.emptySearchHint") : t("prLinks.emptyLinkedHint")}
            </Text>
          </View>
        ) : (
          matchedItems.map((item) => (
            <WorkspaceLinkResultCard
              key={item.key}
              item={item}
              labelColorsForHost={labelColorsByHost.get(item.hostId) ?? null}
              showHost={connectedHostCount > 1}
              supportsWorkspaceBrowser={supportsWorkspaceBrowser}
              canOpenWorkspace={Boolean(navigation?.openWorkspace)}
              isDark={isDark}
              compactLayout={layout.compact}
              platform={layout.platform}
              mono={mono}
              theme={theme}
              onOpenWorkspace={handleOpenWorkspace}
              onOpenExternal={handleOpenExternalSafe}
              onOpenWorkspaceBrowser={handleOpenInWorkspaceBrowser}
            />
          ))
        )}
      </ScrollView>
    </View>
  );
});

const WorkspaceLinkResultCard = memo(function WorkspaceLinkResultCard({
  item,
  labelColorsForHost,
  showHost,
  supportsWorkspaceBrowser,
  canOpenWorkspace,
  isDark,
  compactLayout,
  platform,
  mono,
  theme,
  onOpenWorkspace,
  onOpenExternal,
  onOpenWorkspaceBrowser,
}: {
  item: SidebarWorkspaceItem;
  labelColorsForHost: ReadonlyMap<
    string,
    import("../shared/contracts.js").IdentityColorName
  > | null;
  showHost: boolean;
  supportsWorkspaceBrowser: boolean;
  canOpenWorkspace: boolean;
  isDark: boolean;
  compactLayout: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginTheme;
  onOpenWorkspace(item: SidebarWorkspaceItem): void;
  onOpenExternal(url: string): void;
  onOpenWorkspaceBrowser(item: SidebarWorkspaceItem, url: string): void;
}) {
  const { t } = useTeamCollabTranslation();

  const cr = item.changeRequest ?? null;
  const linkedIssues = item.linkedIssues ?? [];
  const servicePorts = item.servicePorts ?? [];

  let prTone: StatusTone = "neutral";
  let prStateLabel = "";
  let prColor = theme.colors.foreground;
  let prIcon = "GitPullRequest";
  let prDisplayId = "";
  if (cr) {
    const sigil = cr.forgeKind === "gitlab" ? "!" : "#";
    if (cr.number !== null) {
      prDisplayId = `${sigil}${cr.number}`;
    } else {
      prDisplayId = cr.forgeKind === "gitlab" ? "MR" : "PR";
    }
    if (cr.state === "open") {
      prTone = "success";
      prStateLabel = t("sidebarRow.prStateOpen");
      prColor = theme.colors.statusSuccess;
    } else if (cr.state === "merged") {
      prTone = "merged";
      prStateLabel = t("sidebarRow.prStateMerged");
      prColor = resolveMergedStatusColor(isDark);
      prIcon = "GitMerge";
    } else if (cr.state === "closed") {
      prTone = "danger";
      prStateLabel = t("sidebarRow.prStateClosed");
      prColor = theme.colors.statusDanger;
    } else if (cr.state === "draft") {
      prTone = "neutral";
      prStateLabel = t("sidebarRow.prStateDraft");
      prColor = theme.colors.foregroundMuted;
      prIcon = "GitPullRequestDraft";
    } else {
      prTone = "accent";
      prStateLabel = t("sidebarRow.prStateUnknown");
      prColor = theme.colors.accent;
    }
  }

  let ownerColor = theme.colors.foregroundMuted;
  if (item.owner) {
    const isBot = item.owner.kind === "bot" || item.owner.id === SYSTEM_BOT_MEMBER_ID;
    ownerColor = isBot ? theme.colors.accent : resolveMemberIdentityColor(item.owner.id, isDark);
  }

  const primaryBrowserUrl =
    cr?.url ??
    linkedIssues.find((iss) => Boolean(iss.url))?.url ??
    servicePorts.find((svc) => Boolean(svc.proxyUrl))?.proxyUrl ??
    null;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {/* Top Row: Workspace Title + Open Action */}
      <View style={styles.cardTopRow}>
        <View style={styles.cardTitleBlock}>
          <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.colors.foreground }]}>
            {item.title}
          </Text>
          <View style={styles.metaStrip}>
            {showHost ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.metaText,
                  {
                    color: resolveHostIdentityColor(item.hostId, isDark),
                    fontFamily: mono,
                  },
                ]}
              >
                {item.hostName ?? item.hostId}
              </Text>
            ) : null}
            {item.owner ? (
              <Text
                numberOfLines={1}
                style={[styles.metaText, { color: ownerColor, fontFamily: mono }]}
              >
                {`@${item.owner.id}`}
              </Text>
            ) : null}
            {item.projectName || item.branch ? (
              <Text
                numberOfLines={1}
                style={[styles.metaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
              >
                {item.projectName && item.branch
                  ? `${item.projectName} · ${item.branch}`
                  : (item.projectName ?? item.branch)}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.cardActionButtons}>
          {supportsWorkspaceBrowser && primaryBrowserUrl ? (
            <ActionButton
              label={t("prLinks.openInWorkspaceBrowserAction")}
              icon="Globe"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => onOpenWorkspaceBrowser(item, primaryBrowserUrl)}
            />
          ) : null}
          {canOpenWorkspace ? (
            <ActionButton
              label={t("prLinks.openWorkspaceAction")}
              icon="ArrowUpRight"
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => onOpenWorkspace(item)}
            />
          ) : null}
        </View>
      </View>

      {/* Interactive Links Row: PR/MR, Issues, Service Ports */}
      {cr || linkedIssues.length > 0 || servicePorts.length > 0 ? (
        <View style={styles.linksRow}>
          {cr ? (
            <InteractiveLinkChip
              label={cr.title ? `${prDisplayId} · ${cr.title}` : prDisplayId}
              accessibilityLabel={t("prLinks.openExternalLabel", { target: prDisplayId })}
              icon={prIcon}
              iconColor={prColor}
              trailingIcon="ExternalLink"
              textColor={prColor}
              monoFont={mono}
              compactTouch={compactLayout}
              theme={theme}
              onPress={() => onOpenExternal(cr.url)}
            />
          ) : null}

          {cr ? (
            <StatusTag label={prStateLabel} tone={prTone} platform={platform} theme={theme} />
          ) : null}

          {cr?.hasConflict ? (
            <StatusTag
              label={t("sidebarRow.prConflictBadge")}
              icon="AlertTriangle"
              tone="danger"
              platform={platform}
              theme={theme}
            />
          ) : null}

          {linkedIssues.map((iss) => {
            if (iss.url) {
              return (
                <InteractiveLinkChip
                  key={`${iss.kind}:${iss.number}`}
                  label={iss.label}
                  accessibilityLabel={t("prLinks.openExternalLabel", { target: iss.label })}
                  icon="Hash"
                  trailingIcon="ExternalLink"
                  textColor={theme.colors.foreground}
                  monoFont={mono}
                  compactTouch={compactLayout}
                  theme={theme}
                  onPress={() => onOpenExternal(iss.url!)}
                />
              );
            }
            return (
              <StatusTag
                key={`${iss.kind}:${iss.number}`}
                label={iss.label}
                mono
                platform={platform}
                theme={theme}
              />
            );
          })}

          {servicePorts.map((svc) => {
            const portLabel = t("prLinks.portLabel", { port: svc.port, name: svc.scriptName });
            let portColor = theme.colors.foregroundMuted;
            if (svc.status === "healthy") {
              portColor = theme.colors.statusSuccess;
            } else if (svc.status === "error") {
              portColor = theme.colors.statusDanger;
            }
            if (svc.proxyUrl) {
              return (
                <InteractiveLinkChip
                  key={`${svc.scriptName}:${svc.port}`}
                  label={portLabel}
                  accessibilityLabel={t("prLinks.openExternalLabel", { target: portLabel })}
                  icon="Radio"
                  iconColor={portColor}
                  trailingIcon="ExternalLink"
                  textColor={portColor}
                  monoFont={mono}
                  compactTouch={compactLayout}
                  theme={theme}
                  onPress={() => onOpenExternal(svc.proxyUrl!)}
                />
              );
            }
            return (
              <StatusTag
                key={`${svc.scriptName}:${svc.port}`}
                label={portLabel}
                mono
                platform={platform}
                theme={theme}
              />
            );
          })}
        </View>
      ) : null}

      {/* Labels & Note Footer */}
      {item.labels.length > 0 || item.note ? (
        <View style={styles.footerRow}>
          {item.labels.map((lbl) => (
            <WorkspaceLabelPill
              key={lbl}
              label={lbl}
              catalog={labelColorsForHost}
              isDark={isDark}
              monoFont={mono}
              theme={theme}
            />
          ))}
          {item.note ? (
            <Text
              numberOfLines={1}
              style={[styles.notePreview, { color: theme.colors.foregroundMuted }]}
            >
              {item.note}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  headerPanel: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  titleBlock: {
    gap: 4,
  },
  titleText: {
    fontSize: 18,
    fontWeight: "600",
  },
  subtitleText: {
    fontSize: 13,
    fontWeight: "400",
  },
  controlsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  searchInputShell: {
    flex: 1,
    minWidth: 220,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 4,
  },
  clearBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  clearBtnCompact: {
    width: 36,
    height: 36,
    borderRadius: 18,
  },
  scopeBarRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  resultCountText: {
    fontSize: 12,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  listScroll: {
    flex: 1,
  },
  listContent: {
    padding: 16,
    gap: 8,
    paddingBottom: 40,
  },
  emptyCard: {
    padding: 20,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "500",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "400",
  },
  card: {
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    gap: 8,
  },
  cardTopRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitleBlock: {
    flex: 1,
    minWidth: 180,
    gap: 4,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: "500",
    lineHeight: 18,
  },
  metaStrip: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  metaText: {
    fontSize: 12,
    fontWeight: "400",
  },
  cardActionButtons: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  linksRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  footerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  notePreview: {
    fontSize: 12,
    fontWeight: "400",
    flexShrink: 1,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
