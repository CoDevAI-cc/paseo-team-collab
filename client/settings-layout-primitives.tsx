import React, { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";

export interface ResponsiveSettingsRowProps {
  label: string;
  hint?: string;
  error?: string | null;
  compact: boolean;
  theme: PluginTheme;
  testID?: string;
  children?: React.ReactNode;
}

export function ResponsiveSettingsRow({
  label,
  hint,
  error,
  compact,
  theme,
  testID,
  children,
}: ResponsiveSettingsRowProps) {
  if (!compact) {
    return (
      <SettingsRow label={label} hint={hint} error={error} testID={testID}>
        {children}
      </SettingsRow>
    );
  }
  return (
    <View testID={testID} style={styles.stackedRow}>
      <View style={styles.labelBlock}>
        <Text style={[styles.labelText, { color: theme.colors.foreground }]}>{label}</Text>
        {hint ? (
          <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>{hint}</Text>
        ) : null}
        {error ? (
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{error}</Text>
        ) : null}
      </View>
      {children ? <View style={styles.stackedControlWrap}>{children}</View> : null}
    </View>
  );
}

export interface ResponsiveSettingsSelectProps<Value extends string = string> {
  label: string;
  hint?: string;
  value: Value;
  options: readonly { label: string; value: Value }[];
  disabled?: boolean;
  compact: boolean;
  theme: PluginTheme;
  testID?: string;
  onValueChange(next: Value): void;
}

export function ResponsiveSettingsSelect<Value extends string = string>({
  label,
  hint,
  value,
  options,
  disabled = false,
  compact,
  theme,
  testID,
  onValueChange,
}: ResponsiveSettingsSelectProps<Value>) {
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (disabled) {
      setPickerOpen(false);
    }
  }, [disabled]);

  if (!compact) {
    return (
      <SettingsSelect
        label={label}
        hint={hint}
        value={value}
        options={options}
        disabled={disabled}
        testID={testID}
        onValueChange={onValueChange}
      />
    );
  }

  const currentLabel = options.find((opt) => opt.value === value)?.label ?? value;
  const isExpanded = pickerOpen && !disabled;

  return (
    <View testID={testID} style={styles.stackedRow}>
      <View style={styles.labelBlock}>
        <Text style={[styles.labelText, { color: theme.colors.foreground }]}>{label}</Text>
        {hint ? (
          <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>{hint}</Text>
        ) : null}
      </View>
      <Pressable
        testID={testID ? `${testID}-trigger` : undefined}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, expanded: isExpanded }}
        disabled={disabled}
        onPress={() => setPickerOpen((prev) => !prev)}
        style={({ pressed }) => [
          styles.selectTrigger,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: isExpanded ? theme.colors.accent : theme.colors.border,
            opacity: disabled ? 0.55 : 1,
          },
          pressed && !disabled && styles.pressedDim,
        ]}
      >
        <Text
          numberOfLines={1}
          style={[styles.selectTriggerText, { color: theme.colors.foreground }]}
        >
          {currentLabel}
        </Text>
        <Icon
          name={isExpanded ? "ChevronUp" : "ChevronDown"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
      {isExpanded ? (
        <View
          testID={testID ? `${testID}-options` : undefined}
          style={[
            styles.inlineOptionsList,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <Pressable
                key={opt.value}
                testID={testID ? `${testID}-option-${opt.value}` : undefined}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  onValueChange(opt.value);
                  setPickerOpen(false);
                }}
                style={({ pressed }) => [
                  styles.optionRow,
                  {
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && styles.pressedDim,
                ]}
              >
                <Text
                  numberOfLines={2}
                  style={[
                    styles.optionLabel,
                    {
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: selected ? "600" : "400",
                    },
                  ]}
                >
                  {opt.label}
                </Text>
                {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stackedRow: {
    flexDirection: "column",
    width: "100%",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  labelBlock: {
    gap: 3,
  },
  labelText: {
    fontSize: 14,
    fontWeight: "400",
  },
  hintText: {
    fontSize: 12,
    lineHeight: 16,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 16,
  },
  stackedControlWrap: {
    width: "100%",
  },
  selectTrigger: {
    width: "100%",
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  selectTriggerText: {
    flex: 1,
    fontSize: 13,
  },
  inlineOptionsList: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 10,
    padding: 6,
    gap: 6,
  },
  optionRow: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  optionLabel: {
    flex: 1,
    fontSize: 13,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
