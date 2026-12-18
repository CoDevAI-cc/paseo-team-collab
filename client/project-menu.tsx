import React, { memo, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useProject, type ProjectRef } from "@getpaseo/plugin/client";
import { copyText, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { ModalMenuItem } from "./group-editor.js";
import { useTeamCollabTranslation } from "./messages.js";
import type { ProjectTarget } from "./move-project.js";

export interface ProjectMenuTarget extends ProjectTarget {
  ref: ProjectRef | null;
  fallbackPath?: string | null;
  workspaceCount: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
}

function errorText(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

const ProjectSnapshotItems = memo(function ProjectSnapshotItems({
  reference,
  fallbackPath,
  busy,
  onNewWorkspace,
  onCopyPath,
  theme,
}: {
  reference: ProjectRef;
  fallbackPath?: string | null;
  busy: boolean;
  onNewWorkspace(reference: ProjectRef): void;
  onCopyPath(path: string): void;
  theme: PluginTheme;
}) {
  const { t } = useTeamCollabTranslation();
  const rootPath = useProject(reference, (project) => project.rootPath) ?? fallbackPath ?? null;

  return (
    <>
      <ModalMenuItem
        label={t("projectMenu.newWorkspace")}
        icon="Plus"
        disabled={busy}
        onPress={() => onNewWorkspace(reference)}
        theme={theme}
      />
      <ModalMenuItem
        label={t("projectMenu.copyPath")}
        icon="Copy"
        disabled={busy || !rootPath}
        onPress={() => {
          if (rootPath) onCopyPath(rootPath);
        }}
        theme={theme}
      />
    </>
  );
});

/** Project actions modal: new workspace, copy path, edit appearance, move to group, reorder, batch archive. */
export const ProjectMenuModal = memo(function ProjectMenuModal({
  project,
  onNewWorkspace,
  onEdit,
  onMove,
  onMoveStep,
  onBatchArchive,
  onClose,
  theme,
}: {
  project: ProjectMenuTarget | null;
  onNewWorkspace(reference: ProjectRef): void;
  onEdit(project: ProjectTarget): void;
  onMove(project: ProjectTarget): void;
  onMoveStep(project: ProjectTarget, direction: -1 | 1): void;
  onBatchArchive(project: ProjectTarget): void;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBusy(false);
    setError(null);
  }, [project?.key]);

  const copyPath = async (path: string) => {
    setBusy(true);
    setError(null);
    try {
      await copyText(path);
      toast.show(t("projectMenu.copiedPath"), { variant: "success" });
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={project?.title ?? t("projectMenu.fallbackTitle")}
      open={project !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.content}>
        {project ? (
          <>
            {project.ref ? (
              <ProjectSnapshotItems
                reference={project.ref}
                fallbackPath={project.fallbackPath}
                busy={busy}
                onNewWorkspace={(ref) => {
                  onClose();
                  onNewWorkspace(ref);
                }}
                onCopyPath={(p) => void copyPath(p)}
                theme={theme}
              />
            ) : null}
            {!project.ref && project.fallbackPath ? (
              <ModalMenuItem
                label={t("projectMenu.copyPath")}
                icon="Copy"
                disabled={busy}
                onPress={() => void copyPath(project.fallbackPath!)}
                theme={theme}
              />
            ) : null}

            {project.ref || project.fallbackPath ? (
              <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
            ) : null}

            <ModalMenuItem
              label={t("projectMenu.editAppearance")}
              icon="Palette"
              disabled={busy}
              onPress={() => onEdit({ key: project.key, title: project.title })}
              theme={theme}
            />
            <ModalMenuItem
              label={t("groupMenu.moveToGroup")}
              icon="FolderInput"
              disabled={busy}
              onPress={() => onMove({ key: project.key, title: project.title })}
              theme={theme}
            />

            {project.canMoveUp ? (
              <ModalMenuItem
                label={t("projectMenu.moveUp")}
                icon="ArrowUp"
                disabled={busy}
                onPress={() => {
                  onMoveStep({ key: project.key, title: project.title }, -1);
                  onClose();
                }}
                theme={theme}
              />
            ) : null}
            {project.canMoveDown ? (
              <ModalMenuItem
                label={t("projectMenu.moveDown")}
                icon="ArrowDown"
                disabled={busy}
                onPress={() => {
                  onMoveStep({ key: project.key, title: project.title }, 1);
                  onClose();
                }}
                theme={theme}
              />
            ) : null}

            {project.workspaceCount > 0 ? (
              <>
                <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
                <ModalMenuItem
                  label={t("projectMenu.archiveWorkspaces")}
                  icon="Archive"
                  danger
                  disabled={busy}
                  onPress={() => onBatchArchive({ key: project.key, title: project.title })}
                  theme={theme}
                />
              </>
            ) : null}
          </>
        ) : null}

        {error ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{error}</Text>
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
  errorText: {
    fontSize: 12,
    marginTop: 6,
    paddingHorizontal: 10,
  },
});
