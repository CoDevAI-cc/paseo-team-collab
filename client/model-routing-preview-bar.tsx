import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  HostModelRoutingSettingsSchema,
  ROUTING_RISK_LEVELS,
  ROUTING_TRIGGER_SOURCES,
  type HostModelRoutingSettings,
  type RoutingCandidateTraceEntry,
  type RoutingRiskLevel,
  type RoutingTriggerSource,
  type TeamCollabModelRoutingPoolInspectOutput,
  type TeamCollabModelRoutingPreviewInput,
  type TeamCollabModelRoutingPreviewOutput,
} from "../shared/contracts.js";
import { useTeamCollabTranslation } from "./messages.js";
import { monoFontFamily, SegmentedTabs, StatusTag, type SegmentedOption } from "./ui-primitives.js";

export interface ModelRoutingPreviewBarProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  draft: HostModelRoutingSettings;
  presetIds: readonly string[];
  poolSpecs: readonly string[];
  poolInspect: TeamCollabModelRoutingPoolInspectOutput | null;
  previewRpc(
    input: TeamCollabModelRoutingPreviewInput,
  ): Promise<TeamCollabModelRoutingPreviewOutput>;
  hostId?: string;
  active: boolean;
  draftValidationError?: string | null;
}

const PREVIEW_DEBOUNCE_MS = 250;

function formatSlotLabel(
  active: number,
  soft: number | null | undefined,
  hard: number | null | undefined,
): { active: string; soft: string; hard: string } {
  return {
    active: String(active),
    soft: typeof soft === "number" ? String(soft) : "-",
    hard: typeof hard === "number" ? String(hard) : "-",
  };
}

function splitReasonTags(reason: string | undefined): string[] {
  if (!reason) return [];
  return reason
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function getReasonTagTone(tag: string): "warning" | "accent" | "neutral" {
  if (
    tag.includes("degraded") ||
    tag.includes("overflow") ||
    tag.includes("readonly_unsupported") ||
    tag.includes("readonly_warn") ||
    tag.includes("scenario_unknown")
  ) {
    return "warning";
  }
  if (
    tag.includes("heterogeneous") ||
    tag.includes("least_loaded") ||
    tag.startsWith("scenario:")
  ) {
    return "accent";
  }
  return "neutral";
}

function getTraceStatusTone(
  status: RoutingCandidateTraceEntry["status"],
): "success" | "danger" | "neutral" {
  if (status === "selected") return "success";
  if (status === "eliminated") return "danger";
  return "neutral";
}

function getTraceConcurrencyTone(
  concurrency: RoutingCandidateTraceEntry["concurrency"],
): "danger" | "warning" | "neutral" {
  if (concurrency?.hardLimited) return "danger";
  if (concurrency?.softSaturated) return "warning";
  return "neutral";
}

export const ModelRoutingPreviewBar = memo(function ModelRoutingPreviewBar({
  theme,
  layout,
  draft,
  presetIds,
  poolSpecs,
  poolInspect,
  previewRpc,
  hostId,
  active,
  draftValidationError,
}: ModelRoutingPreviewBarProps) {
  const { t } = useTeamCollabTranslation();
  const mono = monoFontFamily(layout.platform);

  const [presetId, setPresetId] = useState<string>(() =>
    presetIds.includes("review") ? "review" : (presetIds[0] ?? "impl"),
  );
  const [risk, setRisk] = useState<RoutingRiskLevel>("normal");
  const [triggerSource, setTriggerSource] = useState<RoutingTriggerSource>("manual");
  const [producerProvider, setProducerProvider] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<TeamCollabModelRoutingPreviewOutput | null>(null);
  const [traceExpanded, setTraceExpanded] = useState<boolean>(false);

  const effectivePresetId = presetIds.includes(presetId) ? presetId : (presetIds[0] ?? "impl");
  const isHeteroStage = Boolean(
    effectivePresetId === "review" || draft.presets[effectivePresetId]?.heterogeneous,
  );

  const requestSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const previewRpcRef = useRef(previewRpc);
  previewRpcRef.current = previewRpc;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const draftSignature = useMemo(() => JSON.stringify(draft), [draft]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setTimeout(() => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setLoading(true);
      setErrorMsg(null);

      if (draftValidationError) {
        setResult(null);
        setErrorMsg(draftValidationError);
        setLoading(false);
        return;
      }

      const safeDraftResult = HostModelRoutingSettingsSchema.safeParse(draft);
      if (!safeDraftResult.success) {
        const firstIssue = safeDraftResult.error.issues[0];
        const issuePath = firstIssue?.path?.length ? firstIssue.path.join(".") : "modelRouting";
        const issueMessage = firstIssue?.message ?? t("modelRouting.validationSchemaFailed");
        setResult(null);
        setErrorMsg(
          t("modelRouting.previewDraftInvalid", {
            path: issuePath,
            message: issueMessage,
          }),
        );
        setLoading(false);
        return;
      }

      const draftSettings = safeDraftResult.data;
      const trimmedProducer = producerProvider.trim();

      void previewRpcRef
        .current({
          draftSettings,
          presetId: effectivePresetId,
          risk,
          triggerSource,
          ...(trimmedProducer ? { producerProvider: trimmedProducer } : {}),
        })
        .then((res) => {
          if (!mountedRef.current || seq !== requestSeqRef.current) {
            return;
          }
          setResult(res && typeof res === "object" && "ok" in res ? res : null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || seq !== requestSeqRef.current) {
            return;
          }
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      requestSeqRef.current += 1;
    };
  }, [
    active,
    draft,
    draftSignature,
    draftValidationError,
    effectivePresetId,
    hostId,
    producerProvider,
    risk,
    t,
    triggerSource,
  ]);

  const riskOptions: readonly SegmentedOption<RoutingRiskLevel>[] = useMemo(
    () =>
      ROUTING_RISK_LEVELS.map((level) => ({
        value: level,
        label: t(`modelRouting.risk.${level}`),
      })),
    [t],
  );

  const selectedTraceEntry: RoutingCandidateTraceEntry | undefined = useMemo(() => {
    if (!result?.ok || !result.decision) return undefined;
    return result.trace.find(
      (item) => item.status === "selected" || item.spec === result.decision?.actualProvider,
    );
  }, [result]);

  const selectedSlotCounts = useMemo(() => {
    if (!result?.ok || !result.decision) return null;
    if (selectedTraceEntry?.concurrency) {
      return formatSlotLabel(
        selectedTraceEntry.concurrency.modelActive,
        selectedTraceEntry.concurrency.modelSoftLimit,
        selectedTraceEntry.concurrency.modelHardLimit,
      );
    }
    const spec = result.decision.actualProvider;
    const entry = draft.catalog[spec];
    const activeCount = poolInspect?.concurrencyByModel[spec] ?? 0;
    return formatSlotLabel(
      activeCount,
      entry?.softConcurrencyLimit ?? null,
      entry?.hardConcurrencyLimit ?? null,
    );
  }, [draft.catalog, poolInspect?.concurrencyByModel, result, selectedTraceEntry]);

  const reasonTags = useMemo(
    () => splitReasonTags(result?.ok ? result.decision?.reason : undefined),
    [result],
  );

  return (
    <View
      testID="model-routing-preview-bar"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerTitleWrap}>
          <Icon name="Play" size={14} color={theme.colors.accent} />
          <Text style={[styles.heading, { color: theme.colors.foreground }]}>
            {t("modelRouting.previewHeading")}
          </Text>
          {loading ? (
            <StatusTag
              label={t("modelRouting.previewRunning")}
              tone="accent"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
        </View>
        {result ? (
          <StatusTag
            label={t(`modelRouting.loadBalance.${result.loadBalanceMode}`)}
            tone="neutral"
            platform={layout.platform}
            theme={theme}
          />
        ) : null}
      </View>

      {/* Stage selector chips */}
      <View style={styles.controlBlock}>
        <Text style={[styles.controlLabel, { color: theme.colors.foregroundMuted }]}>
          {t("modelRouting.previewStageLabel")}
        </Text>
        <View style={styles.chipRow}>
          {presetIds.map((id) => {
            const selected = id === effectivePresetId;
            return (
              <Pressable
                key={id}
                testID={`model-routing-preview-preset-${id}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setPresetId(id)}
                style={({ pressed }) => [
                  styles.chip,
                  {
                    minHeight: layout.compact ? 32 : 26,
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && styles.pressedDim,
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    {
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontFamily: mono,
                      fontWeight: selected ? "600" : "400",
                    },
                  ]}
                >
                  {id}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Risk + Producer row */}
      <View style={layout.compact ? styles.stackedCols : styles.twoCols}>
        <View style={styles.col}>
          <Text style={[styles.controlLabel, { color: theme.colors.foregroundMuted }]}>
            {t("modelRouting.previewRiskLabel")}
          </Text>
          <SegmentedTabs<RoutingRiskLevel>
            testID="model-routing-preview-risk"
            itemTestIdPrefix="model-routing-preview-risk"
            options={riskOptions}
            value={risk}
            compactLayout={layout.compact}
            theme={theme}
            onChange={setRisk}
          />
        </View>

        <View style={styles.col}>
          <Text
            style={[
              styles.controlLabel,
              { color: isHeteroStage ? theme.colors.accent : theme.colors.foregroundMuted },
            ]}
          >
            {t("modelRouting.previewProducerLabel")}
          </Text>
          <TextInput
            testID="model-routing-preview-producer-input"
            value={producerProvider}
            placeholder="provider/model"
            placeholderTextColor={theme.colors.foregroundMuted}
            onChangeText={setProducerProvider}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: isHeteroStage ? theme.colors.accent : theme.colors.border,
                fontFamily: mono,
              },
            ]}
          />
          {isHeteroStage ? (
            <Text style={[styles.helperHint, { color: theme.colors.accent }]}>
              {t("modelRouting.previewProducerReviewHint")}
            </Text>
          ) : null}
          {poolSpecs.length > 0 ? (
            <View style={styles.chipRow}>
              {poolSpecs.slice(0, 4).map((spec) => {
                const picked = producerProvider.trim() === spec;
                return (
                  <Pressable
                    key={spec}
                    testID={`model-routing-preview-producer-pick-${spec}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: picked }}
                    onPress={() => setProducerProvider(picked ? "" : spec)}
                    style={({ pressed }) => [
                      styles.smallChip,
                      {
                        backgroundColor: picked ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: picked ? theme.colors.accent : theme.colors.border,
                      },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.smallChipText,
                        {
                          color: picked ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontFamily: mono,
                        },
                      ]}
                    >
                      {spec}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      </View>

      {/* Trigger source chips */}
      <View style={styles.controlBlock}>
        <Text style={[styles.controlLabel, { color: theme.colors.foregroundMuted }]}>
          {t("modelRouting.previewTriggerLabel")}
        </Text>
        <View style={styles.chipRow}>
          {ROUTING_TRIGGER_SOURCES.map((src) => {
            const selected = src === triggerSource;
            return (
              <Pressable
                key={src}
                testID={`model-routing-preview-trigger-${src}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setTriggerSource(src)}
                style={({ pressed }) => [
                  styles.smallChip,
                  {
                    minHeight: layout.compact ? 30 : 24,
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && styles.pressedDim,
                ]}
              >
                <Text
                  style={[
                    styles.smallChipText,
                    {
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: selected ? "600" : "400",
                    },
                  ]}
                >
                  {t(`modelRouting.trigger.${src}`)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Result readout */}
      {(() => {
        let resultBorderColor = theme.colors.border;
        if (errorMsg) {
          resultBorderColor = theme.colors.statusDanger;
        } else if (result && !result.ok) {
          resultBorderColor = theme.colors.statusWarning;
        }

        let resultBody: React.ReactNode = (
          <Text style={[styles.idleText, { color: theme.colors.foregroundMuted }]}>
            {t("modelRouting.previewIdleHint")}
          </Text>
        );
        if (errorMsg) {
          resultBody = (
            <View style={styles.inlineRow}>
              <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
              <Text
                testID="model-routing-preview-error-text"
                style={[styles.resultErrorText, { color: theme.colors.statusDanger }]}
              >
                {t("modelRouting.previewErrorPrefix", { error: errorMsg })}
              </Text>
            </View>
          );
        } else if (result && result.ok && result.decision) {
          resultBody = (
            <View style={styles.resultContent}>
              <View style={styles.resultTopRow}>
                <Text style={[styles.controlLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("modelRouting.previewSelectedLabel")}
                </Text>
                <Text
                  testID="model-routing-preview-selected-model"
                  style={[
                    styles.selectedModelText,
                    { color: theme.colors.foreground, fontFamily: mono },
                  ]}
                >
                  {result.decision.actualProvider}
                </Text>
                {result.decision.thinkingOptionId ? (
                  <StatusTag
                    label={result.decision.thinkingOptionId}
                    tone="accent"
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                ) : null}
                {selectedSlotCounts ? (
                  <StatusTag
                    label={t("modelRouting.previewConcurrencyLabel", selectedSlotCounts)}
                    tone={selectedTraceEntry?.concurrency?.softSaturated ? "warning" : "success"}
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                ) : null}
              </View>
              {reasonTags.length > 0 ? (
                <View testID="model-routing-preview-reasons" style={styles.chipRow}>
                  {reasonTags.map((tag, idx) => (
                    <StatusTag
                      key={`${tag}-${idx}`}
                      label={tag}
                      tone={getReasonTagTone(tag)}
                      mono
                      platform={layout.platform}
                      theme={theme}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          );
        } else if (result) {
          resultBody = (
            <View style={styles.resultContent}>
              <View style={styles.inlineRow}>
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                {result.failureReason ? (
                  <StatusTag
                    label={result.failureReason}
                    tone="danger"
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                ) : null}
                <Text style={[styles.resultErrorText, { color: theme.colors.foreground }]}>
                  {result.failureMessage ?? result.failureReason ?? ""}
                </Text>
              </View>
            </View>
          );
        }

        return (
          <View
            testID="model-routing-preview-result"
            style={[
              styles.resultBox,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: resultBorderColor,
              },
            ]}
          >
            {resultBody}

            {result ? (
              <View style={styles.traceSection}>
                <Pressable
                  testID="model-routing-preview-trace-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: traceExpanded }}
                  onPress={() => setTraceExpanded((prev) => !prev)}
                  style={({ pressed }) => [styles.traceToggleRow, pressed && styles.pressedDim]}
                >
                  <Icon
                    name={traceExpanded ? "ChevronUp" : "ChevronDown"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.traceToggleText, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.previewTraceToggle", { count: result.trace.length })}
                  </Text>
                </Pressable>

                {traceExpanded ? (
                  <View testID="model-routing-preview-trace-list" style={styles.traceList}>
                    {result.trace.length === 0 ? (
                      <Text style={[styles.idleText, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.previewTraceEmpty")}
                      </Text>
                    ) : (
                      result.trace.map((entry, idx) => {
                        const statusTone = getTraceStatusTone(entry.status);
                        let statusLabel = t("modelRouting.previewStatusStandby");
                        if (entry.status === "selected") {
                          statusLabel = t("modelRouting.previewStatusSelected");
                        } else if (entry.status === "eliminated") {
                          statusLabel = t("modelRouting.previewStatusEliminated");
                        }
                        const slots = entry.concurrency
                          ? formatSlotLabel(
                              entry.concurrency.modelActive,
                              entry.concurrency.modelSoftLimit,
                              entry.concurrency.modelHardLimit,
                            )
                          : null;
                        return (
                          <View
                            key={`${entry.spec}-${idx}`}
                            testID={`model-routing-preview-trace-row-${idx}`}
                            style={[
                              styles.traceRow,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <View style={styles.traceRowTop}>
                              <Text
                                style={[
                                  styles.traceSpec,
                                  { color: theme.colors.foreground, fontFamily: mono },
                                ]}
                              >
                                {entry.spec}
                              </Text>
                              <View style={styles.chipRow}>
                                <StatusTag
                                  label={`S${entry.stage}`}
                                  tone="neutral"
                                  mono
                                  platform={layout.platform}
                                  theme={theme}
                                />
                                <StatusTag
                                  label={statusLabel}
                                  tone={statusTone}
                                  platform={layout.platform}
                                  theme={theme}
                                />
                                {entry.circuitOpen ? (
                                  <StatusTag
                                    label={t("modelRouting.previewCircuitOpen")}
                                    tone="danger"
                                    platform={layout.platform}
                                    theme={theme}
                                  />
                                ) : null}
                                {slots ? (
                                  <StatusTag
                                    label={`${slots.active}/${slots.soft}/${slots.hard}`}
                                    tone={getTraceConcurrencyTone(entry.concurrency)}
                                    mono
                                    platform={layout.platform}
                                    theme={theme}
                                  />
                                ) : null}
                              </View>
                            </View>
                            <Text
                              style={[
                                styles.traceMeta,
                                { color: theme.colors.foregroundMuted, fontFamily: mono },
                              ]}
                            >
                              {`${entry.source} · ${entry.family}${entry.reason ? ` · ${entry.reason}` : ""}`}
                            </Text>
                          </View>
                        );
                      })
                    )}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })()}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  headerTitleWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  heading: {
    fontSize: 13,
    fontWeight: "600",
  },
  controlBlock: {
    gap: 6,
  },
  controlLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  twoCols: {
    flexDirection: "row",
    gap: 10,
  },
  stackedCols: {
    gap: 10,
  },
  col: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
    justifyContent: "center",
  },
  chipText: {
    fontSize: 11,
  },
  smallChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    justifyContent: "center",
    maxWidth: 220,
  },
  smallChipText: {
    fontSize: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
    minHeight: 32,
  },
  helperHint: {
    fontSize: 11,
    lineHeight: 15,
  },
  resultBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  resultContent: {
    gap: 6,
  },
  resultTopRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  selectedModelText: {
    fontSize: 13,
    fontWeight: "600",
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  resultErrorText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  idleText: {
    fontSize: 12,
    lineHeight: 16,
  },
  traceSection: {
    gap: 6,
    paddingTop: 4,
  },
  traceToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  traceToggleText: {
    fontSize: 11,
    fontWeight: "500",
  },
  traceList: {
    gap: 6,
  },
  traceRow: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  traceRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  traceSpec: {
    fontSize: 11,
    fontWeight: "600",
  },
  traceMeta: {
    fontSize: 10,
    lineHeight: 14,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
