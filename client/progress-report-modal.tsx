import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  type TextStyle,
  useWindowDimensions,
  View,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { sanitizeProgressPrUrl } from "../shared/contracts.js";
import { getTeamCollabHostEntry, getTeamCollabHosts } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useEnsureSidebarDeviceSettingsBridge } from "./web.js";

export type ProgressMarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; language: string; code: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] };

export type ProgressMarkdownInlineNode =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; label: string; url: string };

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) {
    return false;
  }
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const withoutOuterPipes = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const sentinel = "\u0000PIPE\u0000";
  return withoutOuterPipes
    .replace(/\\\|/g, sentinel)
    .split("|")
    .map((cell) => cell.replaceAll(sentinel, "|").trim());
}

function isHeadingLine(line: string): { level: 1 | 2 | 3; text: string } | null {
  const match = /^(#{1,3})\s+(.+?)\s*$/.exec(line.trim());
  if (!match) {
    return null;
  }
  const rawLevel = match[1]!.length;
  let level: 1 | 2 | 3 = 3;
  if (rawLevel === 1) {
    level = 1;
  } else if (rawLevel === 2) {
    level = 2;
  }
  return { level, text: match[2]! };
}

function isUnorderedListLine(line: string): string | null {
  const match = /^\s*[-*+]\s+(.+)$/.exec(line);
  return match ? match[1]!.trim() : null;
}

function isOrderedListLine(line: string): string | null {
  const match = /^\s*\d+[.)]\s+(.+)$/.exec(line);
  return match ? match[1]!.trim() : null;
}

export function parseProgressMarkdownBlocks(markdown: string): ProgressMarkdownBlock[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: ProgressMarkdownBlock[] = [];

  let inCode = false;
  let codeLanguage = "";
  let codeLines: string[] = [];
  let paragraphLines: string[] = [];
  let listOrdered: boolean | null = null;
  let listItems: string[] = [];
  let pendingTableHeader: string[] | null = null;
  let tableHeaders: string[] | null = null;
  let tableRows: string[][] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({ type: "paragraph", text: paragraphLines.join(" ").trim() });
      paragraphLines = [];
    }
  };

  const flushList = () => {
    if (listOrdered !== null && listItems.length > 0) {
      blocks.push({ type: "list", ordered: listOrdered, items: [...listItems] });
    }
    listOrdered = null;
    listItems = [];
  };

  const flushTable = () => {
    if (tableHeaders) {
      blocks.push({ type: "table", headers: tableHeaders, rows: [...tableRows] });
    } else if (pendingTableHeader) {
      blocks.push({ type: "paragraph", text: pendingTableHeader.join(" | ") });
    }
    pendingTableHeader = null;
    tableHeaders = null;
    tableRows = [];
  };

  const flushNonCode = () => {
    flushParagraph();
    flushList();
    flushTable();
  };

  lines.forEach((rawLine) => {
    const trimmed = rawLine.trim();

    if (inCode) {
      if (trimmed.startsWith("```")) {
        blocks.push({ type: "code", language: codeLanguage, code: codeLines.join("\n") });
        inCode = false;
        codeLanguage = "";
        codeLines = [];
      } else {
        codeLines.push(rawLine);
      }
      return;
    }

    if (trimmed.startsWith("```")) {
      flushNonCode();
      inCode = true;
      codeLanguage = trimmed.slice(3).trim();
      codeLines = [];
      return;
    }

    if (!trimmed) {
      flushNonCode();
      return;
    }

    if (tableHeaders) {
      if (trimmed.includes("|")) {
        tableRows.push(splitTableRow(trimmed));
        return;
      }
      flushTable();
    } else if (pendingTableHeader) {
      if (isTableSeparatorRow(trimmed)) {
        tableHeaders = pendingTableHeader;
        pendingTableHeader = null;
        tableRows = [];
        return;
      }
      flushTable();
    }

    const heading = isHeadingLine(rawLine);
    if (heading) {
      flushNonCode();
      blocks.push({ type: "heading", level: heading.level, text: heading.text });
      return;
    }

    const unorderedItem = isUnorderedListLine(rawLine);
    if (unorderedItem !== null) {
      flushParagraph();
      flushTable();
      if (listOrdered !== false) {
        flushList();
        listOrdered = false;
      }
      listItems.push(unorderedItem);
      return;
    }

    const orderedItem = isOrderedListLine(rawLine);
    if (orderedItem !== null) {
      flushParagraph();
      flushTable();
      if (listOrdered !== true) {
        flushList();
        listOrdered = true;
      }
      listItems.push(orderedItem);
      return;
    }

    if (trimmed.includes("|")) {
      const cells = splitTableRow(trimmed);
      if (cells.length >= 2) {
        flushParagraph();
        flushList();
        pendingTableHeader = cells;
        return;
      }
    }

    flushList();
    paragraphLines.push(trimmed);
  });

  if (inCode) {
    blocks.push({ type: "code", language: codeLanguage, code: codeLines.join("\n") });
  } else {
    flushNonCode();
  }

  return blocks;
}

const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/g;

export function parseProgressMarkdownInline(text: string): ProgressMarkdownInlineNode[] {
  if (!text) {
    return [];
  }
  const nodes: ProgressMarkdownInlineNode[] = [];
  let lastIndex = 0;

  Array.from(text.matchAll(INLINE_TOKEN_RE)).forEach((match) => {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push({ type: "text", text: text.slice(lastIndex, start) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
      nodes.push({ type: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**") && token.endsWith("**") && token.length >= 4) {
      nodes.push({ type: "bold", text: token.slice(2, -2) });
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        const safeUrl = sanitizeProgressPrUrl(linkMatch[2]);
        if (safeUrl) {
          nodes.push({ type: "link", label: linkMatch[1]!, url: safeUrl });
        } else {
          nodes.push({ type: "text", text: linkMatch[1]! });
        }
      } else {
        nodes.push({ type: "text", text: token });
      }
    }
    lastIndex = start + token.length;
  });

  if (lastIndex < text.length) {
    nodes.push({ type: "text", text: text.slice(lastIndex) });
  }
  return nodes;
}

function formatUpdatedAt(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface ProgressReportModalProps {
  open: boolean;
  onClose: () => void;
  botId: string;
  fileName: string;
  title: string;
  hostId?: string | null;
  actorMemberId?: string | null;
  theme: PluginTheme;
  layout?: { width?: number };
}

type ModalLoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "not_found"; fileName: string }
  | { kind: "error"; message: string | null }
  | {
      kind: "ready";
      markdown: string;
      updatedAt: string | null;
      fileName: string;
      localPath: string | null;
    };

export const ProgressReportModal = memo(function ProgressReportModal(
  props: ProgressReportModalProps,
) {
  const { open, onClose, botId, fileName, title, hostId, actorMemberId, theme, layout } = props;
  useEnsureSidebarDeviceSettingsBridge();
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const windowDims = useWindowDimensions();
  const layoutWidth = layout?.width;
  let effectiveWidth = 800;
  if (Number.isFinite(windowDims?.width) && windowDims.width > 0) {
    effectiveWidth = windowDims.width;
  } else if (typeof layoutWidth === "number" && Number.isFinite(layoutWidth) && layoutWidth > 0) {
    effectiveWidth = layoutWidth;
  }
  const isNarrow = effectiveWidth < 600;
  const mono = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

  const [loadState, setLoadState] = useState<ModalLoadState>({ kind: "idle" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      return;
    }

    const seq = ++requestSeqRef.current;
    const hostEntry =
      (hostId ? getTeamCollabHostEntry(hostId) : null) ??
      getTeamCollabHosts().find((h) => typeof h.readBotProgressReport === "function") ??
      null;

    if (!hostEntry?.readBotProgressReport) {
      setLoadState({
        kind: "error",
        message: null,
      });
      return;
    }

    setLoadState({ kind: "loading" });

    void hostEntry
      .readBotProgressReport({
        botId,
        actorMemberId: actorMemberId ?? undefined,
        fileName,
      })
      .then((res) => {
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          return;
        }
        if (!res.found) {
          setLoadState({ kind: "not_found", fileName: res.fileName || fileName });
          return;
        }
        setLoadState({
          kind: "ready",
          markdown: res.markdown,
          updatedAt: res.updatedAt,
          fileName: res.fileName || fileName,
          localPath: res.localPath,
        });
      })
      .catch((err) => {
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setLoadState({ kind: "error", message });
      });
  }, [actorMemberId, botId, fileName, hostId, open, reloadNonce]);

  const handleRetry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const handleCopyPath = useCallback(async () => {
    if (loadState.kind !== "ready" || !loadState.localPath) {
      return;
    }
    try {
      await copyText(loadState.localPath);
      toast.show(t("progressReport.copiedLocalPath"), { variant: "success" });
    } catch {
      toast.error(t("progressReport.copyLocalPathError"));
    }
  }, [loadState, t, toast]);

  const blocks = useMemo(
    () => (loadState.kind === "ready" ? parseProgressMarkdownBlocks(loadState.markdown) : []),
    [loadState],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        body: {
          gap: 10,
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: isNarrow ? 10 : 12,
        },
        desktopMetaBar: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
        },
        metaTextGroup: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        metaTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        metaFileName: {
          fontFamily: mono,
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        metaTime: {
          fontFamily: mono,
          fontSize: 10,
          color: theme.colors.foregroundMuted,
        },
        metaPath: {
          fontFamily: mono,
          fontSize: 10,
          color: theme.colors.foregroundMuted,
        },
        copyBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          borderRadius: 6,
          paddingHorizontal: 9,
          paddingVertical: 5,
          flexShrink: 0,
        },
        copyBtnText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        scroll: {
          flexGrow: 1,
        },
        scrollContent: {
          gap: 10,
          paddingBottom: 16,
        },
        centerBox: {
          alignItems: "center",
          justifyContent: "center",
          paddingVertical: 28,
          paddingHorizontal: 16,
          gap: 10,
        },
        stateTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
          textAlign: "center",
        },
        stateDesc: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
        },
        retryBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          borderRadius: 6,
          paddingHorizontal: 12,
          paddingVertical: 6,
        },
        retryBtnText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        h1: {
          fontSize: 16,
          fontWeight: "700",
          color: theme.colors.foreground,
          marginTop: 2,
        },
        h2: {
          fontSize: 14,
          fontWeight: "700",
          color: theme.colors.foreground,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
          paddingBottom: 4,
          marginTop: 6,
        },
        h3: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
          marginTop: 4,
        },
        paragraph: {
          fontSize: 12,
          lineHeight: 18,
          color: theme.colors.foreground,
        },
        boldText: {
          fontWeight: "700",
          color: theme.colors.foreground,
        },
        inlineCode: {
          fontFamily: mono,
          fontSize: 11,
          backgroundColor: theme.colors.surface2,
          color: theme.colors.accent,
        },
        linkText: {
          color: theme.colors.accent,
          textDecorationLine: "underline",
        },
        listContainer: {
          gap: 4,
        },
        listRow: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 6,
        },
        listBullet: {
          fontSize: 12,
          lineHeight: 18,
          color: theme.colors.foregroundMuted,
          minWidth: 14,
        },
        listText: {
          flex: 1,
          minWidth: 0,
          fontSize: 12,
          lineHeight: 18,
          color: theme.colors.foreground,
        },
        codeBlock: {
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 4,
        },
        codeLang: {
          fontFamily: mono,
          fontSize: 10,
          color: theme.colors.foregroundMuted,
        },
        codeText: {
          fontFamily: mono,
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foreground,
        },
        tableBox: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 6,
          overflow: "hidden",
        },
        tableHeaderRow: {
          flexDirection: "row",
          backgroundColor: theme.colors.surface2,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        },
        tableBodyRow: {
          flexDirection: "row",
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        tableCell: {
          flex: 1,
          minWidth: 0,
          paddingHorizontal: 8,
          paddingVertical: 6,
        },
        tableHeaderText: {
          fontSize: 11,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        tableCellText: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foregroundMuted,
        },
        mobileTableStack: {
          gap: 6,
        },
        mobileTableCard: {
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 6,
          paddingHorizontal: 9,
          paddingVertical: 7,
          gap: 3,
        },
        mobileTableField: {
          fontSize: 11,
          lineHeight: 16,
          color: theme.colors.foreground,
        },
        mobileTableLabel: {
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
      }),
    [isNarrow, mono, theme],
  );

  const renderInline = (text: string, keyPrefix: string) =>
    parseProgressMarkdownInline(text).map((node, index) => {
      const nodeKey = `${keyPrefix}-${index}`;
      if (node.type === "bold") {
        return (
          <Text key={nodeKey} style={styles.boldText}>
            {node.text}
          </Text>
        );
      }
      if (node.type === "code") {
        return (
          <Text key={nodeKey} style={styles.inlineCode}>
            {` ${node.text} `}
          </Text>
        );
      }
      if (node.type === "link") {
        return (
          <Text
            key={nodeKey}
            accessibilityRole="link"
            onPress={() => {
              void openExternalUrl(node.url);
            }}
            style={styles.linkText}
          >
            {node.label}
          </Text>
        );
      }
      return <Text key={nodeKey}>{node.text}</Text>;
    });

  return (
    <Modal
      title={title || t("progressReport.modalFallbackTitle")}
      icon={<Icon name="FileText" size={14} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content scrollable={false} contentContainerStyle={styles.body}>
        {loadState.kind === "loading" || loadState.kind === "idle" ? (
          <View testID="progress-report-modal-loading" style={styles.centerBox}>
            <Loading />
            <Text style={styles.stateDesc}>{t("progressReport.loading")}</Text>
          </View>
        ) : null}

        {loadState.kind === "not_found" ? (
          <View testID="progress-report-modal-not-found" style={styles.centerBox}>
            <Icon name="FileText" size={20} color={theme.colors.foregroundMuted} />
            <Text style={styles.stateTitle}>{t("progressReport.notFoundTitle")}</Text>
            <Text style={styles.stateDesc}>
              {t("progressReport.notFoundHint", { fileName: loadState.fileName })}
            </Text>
            <Pressable
              testID="progress-report-modal-retry-btn"
              accessibilityRole="button"
              accessibilityLabel={t("progressReport.retry")}
              onPress={handleRetry}
              style={styles.retryBtn}
            >
              <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
              <Text style={styles.retryBtnText}>{t("progressReport.retry")}</Text>
            </Pressable>
          </View>
        ) : null}

        {loadState.kind === "error" ? (
          <View testID="progress-report-modal-error" style={styles.centerBox}>
            <Icon name="AlertCircle" size={20} color={theme.colors.statusDanger} />
            <Text style={styles.stateTitle}>{t("progressReport.loadErrorTitle")}</Text>
            <Text style={styles.stateDesc}>
              {t("progressReport.loadErrorHint", {
                error: loadState.message ?? t("progressReport.rpcUnavailable"),
              })}
            </Text>
            <Pressable
              testID="progress-report-modal-retry-btn"
              accessibilityRole="button"
              accessibilityLabel={t("progressReport.retry")}
              onPress={handleRetry}
              style={styles.retryBtn}
            >
              <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
              <Text style={styles.retryBtnText}>{t("progressReport.retry")}</Text>
            </Pressable>
          </View>
        ) : null}

        {loadState.kind === "ready" ? (
          <>
            {!isNarrow ? (
              <View testID="progress-report-modal-path-bar" style={styles.desktopMetaBar}>
                <View style={styles.metaTextGroup}>
                  <View style={styles.metaTitleRow}>
                    <Text numberOfLines={1} style={styles.metaFileName}>
                      {loadState.fileName}
                    </Text>
                    {loadState.updatedAt ? (
                      <Text numberOfLines={1} style={styles.metaTime}>
                        {formatUpdatedAt(loadState.updatedAt)}
                      </Text>
                    ) : null}
                  </View>
                  {loadState.localPath ? (
                    <Text numberOfLines={1} style={styles.metaPath}>
                      {loadState.localPath}
                    </Text>
                  ) : null}
                </View>
                {loadState.localPath ? (
                  <Pressable
                    testID="progress-report-copy-path-btn"
                    accessibilityRole="button"
                    accessibilityLabel={t("progressReport.copyLocalPath")}
                    onPress={() => {
                      void handleCopyPath();
                    }}
                    style={styles.copyBtn}
                  >
                    <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={styles.copyBtnText}>{t("progressReport.copyLocalPath")}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            <ScrollView
              testID="progress-report-modal-content"
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
            >
              {blocks.map((block, blockIdx) => {
                const blockKey = `blk-${blockIdx}`;
                if (block.type === "heading") {
                  let headingStyle: TextStyle = styles.h3;
                  if (block.level === 1) {
                    headingStyle = styles.h1;
                  } else if (block.level === 2) {
                    headingStyle = styles.h2;
                  }
                  return (
                    <Text key={blockKey} style={headingStyle}>
                      {renderInline(block.text, blockKey)}
                    </Text>
                  );
                }
                if (block.type === "paragraph") {
                  return (
                    <Text key={blockKey} style={styles.paragraph}>
                      {renderInline(block.text, blockKey)}
                    </Text>
                  );
                }
                if (block.type === "code") {
                  return (
                    <View key={blockKey} style={styles.codeBlock}>
                      {block.language ? (
                        <Text style={styles.codeLang}>{block.language}</Text>
                      ) : null}
                      <Text style={styles.codeText}>{block.code}</Text>
                    </View>
                  );
                }
                if (block.type === "list") {
                  return (
                    <View key={blockKey} style={styles.listContainer}>
                      {block.items.map((itemText, itemIdx) => (
                        <View key={`${blockKey}-li-${itemIdx}`} style={styles.listRow}>
                          <Text style={styles.listBullet}>
                            {block.ordered ? `${itemIdx + 1}.` : "•"}
                          </Text>
                          <Text style={styles.listText}>
                            {renderInline(itemText, `${blockKey}-li-${itemIdx}`)}
                          </Text>
                        </View>
                      ))}
                    </View>
                  );
                }
                if (isNarrow) {
                  return (
                    <View key={blockKey} style={styles.mobileTableStack}>
                      {block.rows.map((row, rowIdx) => (
                        <View key={`${blockKey}-mr-${rowIdx}`} style={styles.mobileTableCard}>
                          {block.headers.map((header, colIdx) => (
                            <Text
                              key={`${blockKey}-mr-${rowIdx}-c-${colIdx}`}
                              style={styles.mobileTableField}
                            >
                              <Text style={styles.mobileTableLabel}>{`${header}: `}</Text>
                              {renderInline(
                                row[colIdx] ?? "-",
                                `${blockKey}-mr-${rowIdx}-c-${colIdx}`,
                              )}
                            </Text>
                          ))}
                        </View>
                      ))}
                    </View>
                  );
                }
                return (
                  <View key={blockKey} style={styles.tableBox}>
                    <View style={styles.tableHeaderRow}>
                      {block.headers.map((header, colIdx) => (
                        <View key={`${blockKey}-th-${colIdx}`} style={styles.tableCell}>
                          <Text style={styles.tableHeaderText}>{header}</Text>
                        </View>
                      ))}
                    </View>
                    {block.rows.map((row, rowIdx) => (
                      <View key={`${blockKey}-tr-${rowIdx}`} style={styles.tableBodyRow}>
                        {block.headers.map((_header, colIdx) => (
                          <View
                            key={`${blockKey}-tr-${rowIdx}-td-${colIdx}`}
                            style={styles.tableCell}
                          >
                            <Text style={styles.tableCellText}>
                              {renderInline(
                                row[colIdx] ?? "-",
                                `${blockKey}-tr-${rowIdx}-td-${colIdx}`,
                              )}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ))}
                  </View>
                );
              })}
            </ScrollView>
          </>
        ) : null}
      </Modal.Content>
    </Modal>
  );
});
