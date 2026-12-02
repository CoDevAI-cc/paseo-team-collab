import React, { memo, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { Group } from "../shared/groups.js";
import { ModalMenuItem } from "./group-editor.js";
import { useGroups } from "./groups.js";
import { messages } from "./messages.js";
import { ActionButton } from "./ui-primitives.js";

type MenuPage = "menu" | "delete";

/** Group / subgroup actions modal: edit, create subgroup, reorder, collapse/expand projects, delete. */
export const GroupMenuModal = memo(function GroupMenuModal({
  group,
  parent,
  subgroupCount,
  projectCollapseIds,
  collapsedGroups,
  canMoveUp,
  canMoveDown,
  memberId,
  compactLayout,
  onSetCollapsed,
  onEdit,
  onNewSubgroup,
  onMove,
  onClose,
  theme,
}: {
  group: Group | null;
  parent: Group | null;
  subgroupCount: number;
  projectCollapseIds: readonly string[];
  collapsedGroups: ReadonlySet<string>;
  canMoveUp: boolean;
  canMoveDown: boolean;
  memberId?: string | null;
  compactLayout: boolean;
  onSetCollapsed(ids: readonly string[], collapse: boolean): void;
  onEdit(group: Group): void;
  onNewSubgroup(group: Group): void;
  onMove(group: Group): void;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const { state, deleteGroup, moveGroupStep } = useGroups(memberId);
  const [page, setPage] = useState<MenuPage>("menu");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPage("menu");
    setBusy(false);
  }, [group?.id]);

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    try {
      const ok = await action();
      if (ok) onClose();
    } finally {
      setBusy(false);
    }
  };

  const ready = state.status === "ready";
  const anyExpanded = projectCollapseIds.some((id) => !collapsedGroups.has(id));
  const anyCollapsed = projectCollapseIds.some((id) => collapsedGroups.has(id));

  let title = t("groupMenu.fallbackTitle");
  if (page === "delete") {
    title = parent ? t("groupMenu.deleteSubgroupTitle") : t("groupMenu.deleteGroupTitle");
  } else if (group) {
    title = group.name;
  }

  let deleteMessage = "";
  if (group) {
    if (parent) {
      deleteMessage = t("groupMenu.deleteSubgroupConfirm", {
        name: group.name,
        parent: parent.name,
      });
    } else if (subgroupCount > 0) {
      deleteMessage = t("groupMenu.deleteGroupWithSubgroupsConfirm", { name: group.name });
    } else {
      deleteMessage = t("groupMenu.deleteGroupConfirm", { name: group.name });
    }
  }

  return (
    <Modal
      title={title}
      open={group !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.content}>
        {group && page === "menu" && parent ? (
          <>
            <ModalMenuItem
              label={t("groupMenu.editSubgroup")}
              icon="Pencil"
              disabled={busy}
              onPress={() => onEdit(group)}
              theme={theme}
            />
            <ModalMenuItem
              label={t("groupMenu.moveToGroup")}
              icon="FolderInput"
              disabled={busy}
              onPress={() => onMove(group)}
              theme={theme}
            />
            {canMoveUp ? (
              <ModalMenuItem
                label={t("groupMenu.moveUp")}
                icon="ArrowUp"
                disabled={busy || !ready}
                onPress={() => void run(() => moveGroupStep(group.id, -1))}
                theme={theme}
              />
            ) : null}
            {canMoveDown ? (
              <ModalMenuItem
                label={t("groupMenu.moveDown")}
                icon="ArrowDown"
                disabled={busy || !ready}
                onPress={() => void run(() => moveGroupStep(group.id, 1))}
                theme={theme}
              />
            ) : null}
            <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
            <ModalMenuItem
              label={t("groupMenu.deleteSubgroup")}
              icon="Trash2"
              danger
              disabled={busy || !ready}
              onPress={() => setPage("delete")}
              theme={theme}
            />
          </>
        ) : null}

        {group && page === "menu" && !parent ? (
          <>
            <ModalMenuItem
              label={t("groupMenu.editGroup")}
              icon="Pencil"
              disabled={busy}
              onPress={() => onEdit(group)}
              theme={theme}
            />
            <ModalMenuItem
              label={t("groupMenu.newSubgroup")}
              icon="FolderPlus"
              disabled={busy}
              onPress={() => onNewSubgroup(group)}
              theme={theme}
            />
            {canMoveUp ? (
              <ModalMenuItem
                label={t("groupMenu.moveUp")}
                icon="ArrowUp"
                disabled={busy || !ready}
                onPress={() => void run(() => moveGroupStep(group.id, -1))}
                theme={theme}
              />
            ) : null}
            {canMoveDown ? (
              <ModalMenuItem
                label={t("groupMenu.moveDown")}
                icon="ArrowDown"
                disabled={busy || !ready}
                onPress={() => void run(() => moveGroupStep(group.id, 1))}
                theme={theme}
              />
            ) : null}
            {projectCollapseIds.length > 0 ? (
              <>
                <ModalMenuItem
                  label={t("groupMenu.collapseProjects")}
                  icon="FoldVertical"
                  disabled={busy || !anyExpanded}
                  onPress={() => {
                    onSetCollapsed(projectCollapseIds, true);
                    onClose();
                  }}
                  theme={theme}
                />
                <ModalMenuItem
                  label={t("groupMenu.expandProjects")}
                  icon="UnfoldVertical"
                  disabled={busy || !anyCollapsed}
                  onPress={() => {
                    onSetCollapsed(projectCollapseIds, false);
                    onClose();
                  }}
                  theme={theme}
                />
              </>
            ) : null}
            <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
            <ModalMenuItem
              label={t("groupMenu.deleteGroup")}
              icon="Trash2"
              danger
              disabled={busy || !ready}
              onPress={() => setPage("delete")}
              theme={theme}
            />
          </>
        ) : null}

        {group && page === "delete" ? (
          <View style={styles.confirmBox}>
            <Text style={[styles.confirmText, { color: theme.colors.foreground }]}>
              {deleteMessage}
            </Text>
            <View style={styles.confirmActions}>
              <ActionButton
                label={t("groupEditor.cancelAction")}
                variant="ghost"
                compactSize
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => setPage("menu")}
              />
              <ActionButton
                label={t("groupMenu.confirmDeleteAction")}
                variant="danger"
                compactSize
                disabled={busy || !ready}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => void run(() => deleteGroup(group.id))}
              />
            </View>
          </View>
        ) : null}

        {state.saveError ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
            {state.saveError}
          </Text>
        ) : null}
      </Modal.Content>
    </Modal>
  );
});

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 2,
  },
  divider: {
    height: 1,
    marginVertical: 6,
  },
  confirmBox: {
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  confirmText: {
    fontSize: 13,
    lineHeight: 18,
  },
  confirmActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  errorText: {
    fontSize: 12,
    marginTop: 6,
    paddingHorizontal: 10,
  },
});
