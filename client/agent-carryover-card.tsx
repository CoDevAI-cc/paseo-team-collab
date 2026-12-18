import React, { memo, useMemo } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { CrossHostAgentCarryoverTimelineData } from "../shared/contracts.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useEnsureSidebarDeviceSettingsBridge } from "./web.js";

function singleLineText(raw: string | null | undefined, maxLen = 140): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const chars = Array.from(compact);
  return chars.length <= maxLen ? compact : `${chars.slice(0, maxLen).join("")}…`;
}

export const AgentCarryoverCard = memo(function AgentCarryoverCard(
  props: PluginTimelineItemProps<CrossHostAgentCarryoverTimelineData>,
) {
  const { item, theme } = props;
  const payload = item.data;
  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: theme.colors.accent,
          borderRadius: 8,
          padding: 10,
          marginVertical: 4,
          gap: 6,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        titleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 1,
        },
        title: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        badge: {
          backgroundColor: theme.colors.surface2,
          borderRadius: 4,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          paddingHorizontal: 6,
          paddingVertical: 2,
        },
        badgeText: {
          fontSize: 10,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
          fontFamily: mono,
        },
        metaText: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foregroundMuted,
        },
        warningBox: {
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          paddingHorizontal: 8,
          paddingVertical: 6,
        },
        warningText: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.statusWarning,
        },
        turnsBox: {
          backgroundColor: theme.colors.surface0,
          borderRadius: 6,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          paddingHorizontal: 8,
          paddingVertical: 6,
          gap: 4,
        },
        turnLine: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foreground,
        },
        footerHint: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foregroundMuted,
          fontFamily: mono,
        },
      }),
    [mono, theme],
  );

  const sourceSpec = payload.sourceModel
    ? `${payload.sourceProvider}/${payload.sourceModel}`
    : payload.sourceProvider;
  const effectiveSpec = payload.effectiveModel
    ? `${payload.effectiveProvider}/${payload.effectiveModel}`
    : payload.effectiveProvider;
  const harnessMeta = [
    payload.agentHarnessRole,
    payload.agentHarnessPhase,
    payload.agentHarnessTier,
  ]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(" · ");

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Icon name="ArrowRightLeft" size={14} color={theme.colors.accent} />
          <Text style={styles.title}>
            {t("agentCarryover.cardTitle", { host: payload.sourceHostLabel })}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{effectiveSpec}</Text>
        </View>
      </View>

      <Text style={styles.metaText}>
        {t("agentCarryover.sourceSummary", {
          provider: sourceSpec,
          agentId: payload.sourceAgentId,
        })}
        {harnessMeta ? ` · ${harnessMeta}` : ""}
      </Text>

      {payload.providerFallbackReason ? (
        <View style={styles.warningBox}>
          <Text style={styles.warningText}>{payload.providerFallbackReason}</Text>
        </View>
      ) : null}

      {payload.handoffNote ? (
        <Text style={styles.metaText}>
          {t("agentCarryover.handoffNote", { note: singleLineText(payload.handoffNote, 200) })}
        </Text>
      ) : null}

      {payload.recentTurns.length > 0 && (
        <View style={styles.turnsBox}>
          {payload.recentTurns.slice(0, 3).map((turn, idx) => {
            const q = singleLineText(turn.promptPreview, 90);
            const a = singleLineText(turn.resultSummary, 120);
            const line = [
              q ? `${t("agentCarryover.turnPromptPrefix")} ${q}` : "",
              a ? `${t("agentCarryover.turnResultPrefix")} ${a}` : "",
            ]
              .filter(Boolean)
              .join(" → ");
            if (!line) return null;
            return (
              <Text key={`${turn.timestamp}_${idx}`} style={styles.turnLine}>
                • {line}
              </Text>
            );
          })}
        </View>
      )}

      {payload.recentTurns.length === 0 && payload.timelineTail.length > 0 && (
        <View style={styles.turnsBox}>
          {payload.timelineTail.slice(-3).map((entry, idx) => {
            const roleLabels: Record<string, string> = {
              user: t("agentCarryover.roleUser"),
              assistant: t("agentCarryover.roleAssistant"),
              system: t("agentCarryover.roleSystem"),
            };
            const roleLabel = roleLabels[entry.role] ?? t("agentCarryover.roleSystem");
            return (
              <Text key={`${entry.role}_${idx}`} style={styles.turnLine}>
                • [{roleLabel}] {singleLineText(entry.text, 140)}
              </Text>
            );
          })}
        </View>
      )}

      <Text style={styles.footerHint}>
        {t("agentCarryover.mirrorPointer", {
          path: payload.mirrorRelativePath || ".paseo/HANDOFF.md",
          count: payload.openAnnotationCount ?? 0,
        })}
      </Text>
    </View>
  );
});
