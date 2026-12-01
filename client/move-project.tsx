import React, { memo, useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import {
  groupOfProject,
  parentOf,
  subgroupsOf,
  topLevelGroups,
  type Group,
} from "../shared/groups.js";
import { groupColorValue, GroupIconView, ModalBackButton } from "./group-editor.js";
import { useGroups } from "./groups.js";
import { messages } from "./messages.js";

export interface ProjectTarget {
  key: string;
  title: string;
}

const SUBGROUP_INDENT = 28;

const ChoiceRow = memo(function ChoiceRow({
  label,
  selected,
  disabled,
  onPress,
  leading,
  labelColor,
  indent = 0,
  theme,
}: {
  label: string;
  indent?: number;
  labelColor?: string;
  selected: boolean;
  disabled: boolean;
  onPress(): void;
  leading: ReactNode;
  theme: PluginTheme;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choiceRow,
        {
          paddingLeft: 10 + indent,
          backgroundColor:
            (pressed || hovered) && !disabled ? theme.colors.surface2 : "transparent",
          opacity: disabled && !selected ? 0.5 : 1,
        },
      ]}
    >
      <View style={styles.choiceLeading}>{leading}</View>
      <Text
        numberOfLines={1}
        style={[styles.choiceLabel, { color: labelColor ?? theme.colors.foreground }]}
      >
        {label}
      </Text>
      {selected ? <Icon name="Check" color={theme.colors.foreground} size={14} /> : null}
    </Pressable>
  );
});

const GroupChoice = memo(function GroupChoice({
  group,
  selected,
  disabled,
  indent,
  onPress,
  theme,
}: {
  group: Group;
  selected: boolean;
  disabled: boolean;
  indent?: number;
  onPress(): void;
  theme: PluginTheme;
}) {
  const color = groupColorValue(group.color, theme);
  return (
    <ChoiceRow
      label={group.name}
      labelColor={group.color ? color : undefined}
      selected={selected}
      disabled={disabled}
      indent={indent}
      onPress={onPress}
      theme={theme}
      leading={
        group.icon ? (
          <GroupIconView icon={group.icon} color={color} size={14} />
        ) : (
          <View style={[styles.groupDot, { backgroundColor: color }]} />
        )
      }
    />
  );
});

/** Move a project into a group, a 1-level subgroup, or ungrouped. */
export const MoveProjectModal = memo(function MoveProjectModal({
  project,
  onBack,
  onClose,
  onNewGroup,
  theme,
}: {
  project: ProjectTarget | null;
  onBack?(project: ProjectTarget): void;
  onClose(): void;
  onNewGroup(project: ProjectTarget): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const { state, groups, moveProject } = useGroups();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setBusy(false);
  }, [project]);

  const current = project ? (groupOfProject(groups, project.key)?.id ?? null) : null;
  const disabled = state.status !== "ready" || busy;

  const choose = async (groupId: string | null) => {
    if (!project) return;
    if (groupId === current) {
      onClose();
      return;
    }
    setBusy(true);
    const ok = await moveProject(project.key, groupId);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal
      title={
        project ? t("moveGroup.title", { name: project.title }) : t("moveGroup.projectFallback")
      }
      icon={
        project && onBack ? (
          <ModalBackButton onPress={() => onBack(project)} theme={theme} />
        ) : undefined
      }
      open={project !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.content}>
        {topLevelGroups(groups).map((group) => (
          <View key={group.id} style={styles.groupBlock}>
            <GroupChoice
              group={group}
              selected={current === group.id}
              disabled={disabled}
              onPress={() => void choose(group.id)}
              theme={theme}
            />
            {subgroupsOf(groups, group.id).map((subgroup) => (
              <GroupChoice
                key={subgroup.id}
                group={subgroup}
                selected={current === subgroup.id}
                disabled={disabled}
                indent={SUBGROUP_INDENT}
                onPress={() => void choose(subgroup.id)}
                theme={theme}
              />
            ))}
          </View>
        ))}

        <ChoiceRow
          label={t("moveGroup.ungrouped")}
          selected={current === null}
          disabled={disabled}
          onPress={() => void choose(null)}
          theme={theme}
          leading={<Icon name="FolderMinus" color={theme.colors.foregroundMuted} size={14} />}
        />

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <ChoiceRow
          label={t("moveGroup.newGroup")}
          selected={false}
          disabled={disabled}
          onPress={() => {
            if (project) {
              onNewGroup(project);
            }
          }}
          theme={theme}
          leading={<Icon name="Plus" color={theme.colors.foregroundMuted} size={14} />}
        />

        {state.saveError ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
            {state.saveError}
          </Text>
        ) : null}
      </Modal.Content>
    </Modal>
  );
});

/** Move a 1-level subgroup under another top-level group, or promote it to top-level. */
export const MoveGroupModal = memo(function MoveGroupModal({
  group,
  onBack,
  onClose,
  theme,
}: {
  group: Group | null;
  onBack?(group: Group): void;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const { state, groups, moveGroup } = useGroups();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setBusy(false);
  }, [group]);

  const current = group ? (parentOf(groups, group)?.id ?? null) : null;
  const disabled = state.status !== "ready" || busy;

  const choose = async (parentId: string | null) => {
    if (!group) return;
    if (parentId === current) {
      onClose();
      return;
    }
    setBusy(true);
    const ok = await moveGroup(group.id, parentId);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal
      title={group ? t("moveGroup.title", { name: group.name }) : t("moveGroup.subgroupFallback")}
      icon={
        group && onBack ? (
          <ModalBackButton onPress={() => onBack(group)} theme={theme} />
        ) : undefined
      }
      open={group !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.content}>
        {topLevelGroups(groups)
          .filter((entry) => entry.id !== group?.id)
          .map((entry) => (
            <GroupChoice
              key={entry.id}
              group={entry}
              selected={current === entry.id}
              disabled={disabled}
              onPress={() => void choose(entry.id)}
              theme={theme}
            />
          ))}
        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
        <ChoiceRow
          label={t("moveGroup.makeTopLevel")}
          selected={current === null}
          disabled={disabled}
          onPress={() => void choose(null)}
          theme={theme}
          leading={<Icon name="FolderUp" color={theme.colors.foregroundMuted} size={14} />}
        />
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
  groupBlock: {
    gap: 2,
  },
  choiceRow: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingRight: 10,
    borderRadius: 8,
  },
  choiceLeading: {
    width: 18,
    alignItems: "center",
  },
  choiceLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 18,
  },
  groupDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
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
