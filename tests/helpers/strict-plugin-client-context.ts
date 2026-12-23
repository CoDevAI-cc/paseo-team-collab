import type { ComponentType } from "react";
import { vi, type Mock } from "vitest";
import type {
  PluginAttachmentSourceContribution,
  PluginCleanup,
  PluginThemeContribution,
} from "@getpaseo/plugin";
import type {
  PluginAgentPanelContribution,
  PluginButton,
  PluginButtonRegistration,
  PluginClientContext,
  PluginClientSlashCommandContribution,
  PluginCommandCenterItemContribution,
  PluginComposerPillContribution,
  PluginFilePanelContribution,
  PluginHeaderButtonContribution,
  PluginNotificationOpenHandler,
  PluginScreenContribution,
  PluginSettingsScreenContribution,
  PluginSidebarContribution,
  PluginSidebarItemContribution,
  PluginSidebarViewContribution,
  PluginSurfaceProps,
  PluginText,
  PluginTimelineRendererContribution,
  PluginTimelineTransformerContribution,
  PluginWorkspacePanelContribution,
  PluginWorkspaceRowBadgeItemContribution,
} from "@getpaseo/plugin/client";

/**
 * Mirrors Paseo host `CONTRIBUTION_ID` in `packages/app/src/plugins/evaluate.ts`
 * and `requireButtonId` in `packages/app/src/plugins/buttons/validation.ts`.
 *
 * TODO(upstream): Replace with a direct import from `@getpaseo/plugin` once
 * upstream exports `assertContributionId`.
 */
export const PASEO_CONTRIBUTION_ID_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Mirrors Paseo host `BARE_ID` in `packages/app/src/plugins/shortcuts/ids.ts`,
 * used exclusively by `addAction` and `addKeybinding`.
 */
export const PASEO_BARE_ID_RE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;

/**
 * Mirrors Paseo host `requireId(value, label)` in `packages/app/src/plugins/evaluate.ts`.
 *
 * TODO(upstream): Replace with `@getpaseo/plugin`'s `assertContributionId` once exported.
 */
export function assertPaseoContributionId(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  const id = value.trim();
  if (!PASEO_CONTRIBUTION_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return id;
}

/**
 * Mirrors Paseo host `requireButtonId(value)` in `packages/app/src/plugins/buttons/validation.ts`.
 * Unlike `requireId`, the host does NOT trim button IDs before testing the regex.
 */
export function assertPaseoButtonId(value: string): string {
  if (typeof value !== "string" || !PASEO_CONTRIBUTION_ID_RE.test(value)) {
    throw new Error(`Invalid plugin button id: ${String(value)}`);
  }
  return value;
}

/**
 * Mirrors Paseo host `requireBareId(value, label)` in `packages/app/src/plugins/shortcuts/ids.ts`.
 */
export function assertPaseoBareId(value: string, label: string): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!PASEO_BARE_ID_RE.test(id)) {
    throw new Error(
      `Invalid ${label}: ${String(value)} (expected a lowercase id like "list.next")`,
    );
  }
  return id;
}

function isComponentType(value: unknown): boolean {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function isValidPluginText(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidScreenTitle(value: unknown): boolean {
  return typeof value === "function" || isValidPluginText(value);
}

function assertValidButton(button: PluginButton<PluginText>): void {
  if (!button || typeof button !== "object") {
    throw new Error("Invalid plugin button");
  }
  const behavior = button.behavior;
  if (!behavior || typeof behavior !== "object") {
    throw new Error("Invalid plugin button behavior");
  }
  if (behavior.kind === "action") {
    if (typeof behavior.onPress !== "function") {
      throw new Error("Plugin button action needs onPress");
    }
  } else if (behavior.kind === "popover") {
    if (!isComponentType(behavior.Content)) {
      throw new Error("Plugin button popover needs Content");
    }
  } else if (behavior.kind === "menu") {
    if (!Array.isArray(behavior.items)) {
      throw new Error("Invalid plugin button menu entry");
    }
  } else {
    throw new Error("Invalid plugin button behavior");
  }
  if (!isValidPluginText(button.title)) {
    throw new Error("Plugin button needs title");
  }
  if (button.label !== undefined && !isValidPluginText(button.label)) {
    throw new Error("Plugin button needs label");
  }
}

/**
 * Post-0.18.2 upstream `PluginClientContext` additions mirrored locally so strict
 * validation covers every `add*` method in Paseo `upstream/main:evaluate.ts`
 * while staying type-compatible with `@getpaseo/plugin@0.18.2`.
 */
export interface StrictComposerPillItemContribution {
  id: string;
  title: PluginText;
  Component: ComponentType<unknown>;
}

export interface StrictChatFooterItemContribution {
  id: string;
  Component: ComponentType<unknown>;
}

export interface StrictActionContribution {
  id: string;
  title: PluginText;
  context: "global" | "workspace" | "agent";
  icon?: unknown;
  run?: () => void | Promise<void>;
}

export interface StrictKeybindingContribution {
  id?: string;
  action: string;
  combo: string;
  when?: { scope?: string };
}

export interface StrictCommandCenterActionItem {
  id: string;
  action: string;
  keywords?: readonly string[];
}

export type StrictPluginCommandCenterInput =
  | PluginCommandCenterItemContribution<PluginText>
  | StrictCommandCenterActionItem;

export interface StrictPluginClientContextExtensions {
  addSidebarFooterIcon(contribution: PluginSidebarItemContribution<PluginText>): PluginCleanup;
  addComposerPillItem(contribution: StrictComposerPillItemContribution): PluginCleanup;
  addChatFooterItem(contribution: StrictChatFooterItemContribution): PluginCleanup;
  addAction(contribution: StrictActionContribution): PluginCleanup;
  addKeybinding(contribution: StrictKeybindingContribution): PluginCleanup;
  addCommandCenterItem(contribution: StrictPluginCommandCenterInput): PluginCleanup;
}

export type StrictPluginClientContext = Omit<PluginClientContext, "addCommandCenterItem"> &
  StrictPluginClientContextExtensions;

export interface RegisteredButtonEntry<TContribution> {
  id: string;
  workspaceId: string;
  agentId?: string;
  contribution: TContribution;
  handle: {
    update: Mock<(patch: Partial<PluginButton<PluginText>>) => void>;
    remove: Mock<() => void>;
  };
}

export interface StrictPluginClientContextOverrides {
  rpc?: PluginClientContext["rpc"] | ((contract: { name?: string }, input?: unknown) => unknown);
  paseo?: PluginClientContext["paseo"] | Record<string, unknown>;
  i18n?: PluginClientContext["i18n"];
  openScreen?: PluginClientContext["openScreen"];
  openSettings?: PluginClientContext["openSettings"];
  openSurface?: PluginClientContext["openSurface"];
  openPanel?: PluginClientContext["openPanel"];
  composers?: PluginClientContext["composers"];
  playAudio?: PluginClientContext["playAudio"];
  subscribe?: PluginClientContext["subscribe"];
  onNotificationOpen?: PluginClientContext["onNotificationOpen"];
}

export interface StrictPluginClientHarness {
  client: StrictPluginClientContext;
  registered: {
    screens: Map<string, PluginScreenContribution<PluginText>>;
    settingsScreens: Map<string, PluginSettingsScreenContribution<PluginText>>;
    sidebarViews: Map<string, PluginSidebarViewContribution<PluginText>>;
    sidebarHeaderItems: Map<string, PluginSidebarItemContribution<PluginText>>;
    sidebarFooterItems: Map<string, PluginSidebarItemContribution<PluginText>>;
    sidebarFooterIcons: Map<string, PluginSidebarItemContribution<PluginText>>;
    legacySidebarItems: Map<string, PluginSidebarContribution<PluginText>>;
    workspaceRowBadgeItems: Map<string, PluginWorkspaceRowBadgeItemContribution<PluginText>>;
    newWorkspaceItems: Map<string, { id: string; Component: ComponentType<unknown> }>;
    composerItems: Map<string, { id: string; Component: ComponentType<unknown> }>;
    composerPillItems: Map<string, StrictComposerPillItemContribution>;
    workspacePanels: Map<string, PluginWorkspacePanelContribution<PluginText>>;
    agentPanels: Map<string, PluginAgentPanelContribution<PluginText>>;
    filePanels: Map<string, PluginFilePanelContribution<PluginText>>;
    commandCenterItems: Map<string, StrictPluginCommandCenterInput>;
    slashCommands: Map<string, PluginClientSlashCommandContribution<PluginText>>;
    attachmentSources: Map<string, PluginAttachmentSourceContribution<PluginText>>;
    themes: Map<string, PluginThemeContribution<PluginText>>;
    chatFooterItems: Map<string, StrictChatFooterItemContribution>;
    timelineTransformers: Map<string, PluginTimelineTransformerContribution>;
    timelineRenderers: Map<string, PluginTimelineRendererContribution>;
    headerButtons: Map<string, RegisteredButtonEntry<PluginHeaderButtonContribution<PluginText>>>;
    composerPills: Map<string, RegisteredButtonEntry<PluginComposerPillContribution<PluginText>>>;
    actions: Map<string, StrictActionContribution>;
    keybindings: Map<string, StrictKeybindingContribution & { id: string }>;
    notificationOpenHandlers: PluginNotificationOpenHandler[];
  };
  spies: {
    rpc: Mock;
    openScreen: Mock;
    openSettings: Mock;
    openSurface: Mock;
    openPanel: Mock;
    composers: Mock;
    playAudio: Mock;
    subscribe: Mock;
    onNotificationOpen: Mock;
    addSettingsScreen: Mock;
    addScreen: Mock;
    addSurface: Mock;
    addSidebarView: Mock;
    addSidebarItem: Mock;
    addSidebarHeaderItem: Mock;
    addSidebarFooterItem: Mock;
    addSidebarFooterIcon: Mock;
    addWorkspaceRowBadgeItem: Mock;
    addNewWorkspaceItem: Mock;
    addComposerItem: Mock;
    addComposerPillItem: Mock;
    addWorkspacePanel: Mock;
    addAgentPanel: Mock;
    addFilePanel: Mock;
    addCommandCenterItem: Mock;
    addSlashCommand: Mock;
    addAttachmentSource: Mock;
    addTheme: Mock;
    addChatFooterItem: Mock;
    addTimelineTransformer: Mock;
    addTimelineRenderer: Mock;
    addHeaderButton: Mock;
    addComposerPill: Mock;
    addAction: Mock;
    addKeybinding: Mock;
  };
  cleanupAll: () => void;
}

const VALID_COMMAND_CONTEXTS = new Set(["global", "workspace", "agent"]);
const VALID_SLASH_CONTEXTS = new Set(["workspace", "agent"]);

export function createStrictPluginClientContext(
  overrides: StrictPluginClientContextOverrides = {},
): StrictPluginClientHarness {
  const registered: StrictPluginClientHarness["registered"] = {
    screens: new Map(),
    settingsScreens: new Map(),
    sidebarViews: new Map(),
    sidebarHeaderItems: new Map(),
    sidebarFooterItems: new Map(),
    sidebarFooterIcons: new Map(),
    legacySidebarItems: new Map(),
    workspaceRowBadgeItems: new Map(),
    newWorkspaceItems: new Map(),
    composerItems: new Map(),
    composerPillItems: new Map(),
    workspacePanels: new Map(),
    agentPanels: new Map(),
    filePanels: new Map(),
    commandCenterItems: new Map(),
    slashCommands: new Map(),
    attachmentSources: new Map(),
    themes: new Map(),
    chatFooterItems: new Map(),
    timelineTransformers: new Map(),
    timelineRenderers: new Map(),
    headerButtons: new Map(),
    composerPills: new Map(),
    actions: new Map(),
    keybindings: new Map(),
    notificationOpenHandlers: [],
  };

  // Duplicate-ID namespaces mirroring host `evaluate.ts` and `buttons/model.ts`.
  const screenIds = new Set<string>();
  const settingsScreenIds = new Set<string>();
  const sidebarViewIds = new Set<string>();
  const sidebarHeaderItemIds = new Set<string>();
  const sidebarFooterItemIds = new Set<string>();
  const workspaceRowBadgeItemIds = new Set<string>();
  const newWorkspaceItemIds = new Set<string>();
  const composerItemIds = new Set<string>();
  const composerPillItemIds = new Set<string>();
  const workspacePanelIds = new Set<string>();
  const filePanelIds = new Set<string>();
  const commandCenterItemIds = new Set<string>();
  const slashCommandNames = new Set<string>();
  const attachmentSourceIds = new Set<string>();
  const themeIds = new Set<string>();
  const chatFooterItemIds = new Set<string>();
  const timelineTransformerIds = new Set<string>();
  const timelineRendererIds = new Set<string>();
  const actionIds = new Set<string>();
  const keybindingIds = new Set<string>();

  const activeCleanups = new Set<() => void>();

  function trackCleanup(release: () => void): PluginCleanup {
    let active = true;
    const cleanup = () => {
      if (!active) return;
      active = false;
      activeCleanups.delete(cleanup);
      release();
    };
    activeCleanups.add(cleanup);
    return cleanup;
  }

  const rpcSpy = vi.fn(
    (overrides.rpc as ((contract: { name?: string }, input?: unknown) => unknown) | undefined) ??
      (async () => ({})),
  );
  const openScreenSpy = vi.fn(overrides.openScreen ?? (() => {}));
  const openSettingsSpy = vi.fn(overrides.openSettings ?? (() => {}));
  const openSurfaceSpy = vi.fn(overrides.openSurface ?? (() => {}));
  const openPanelSpy = vi.fn(overrides.openPanel ?? (() => {}));
  const composersSpy = vi.fn(overrides.composers ?? (() => []));
  const playAudioSpy = vi.fn(overrides.playAudio ?? (async () => {}));
  const subscribeSpy = vi.fn(
    overrides.subscribe ??
      (() =>
        Object.assign(() => {}, {
          ready: Promise.resolve(),
        })),
  );

  const onNotificationOpenSpy = vi.fn((handler: PluginNotificationOpenHandler) => {
    if (typeof handler !== "function") {
      throw new Error("onNotificationOpen takes a callback function");
    }
    const customCleanup = overrides.onNotificationOpen?.(handler);
    registered.notificationOpenHandlers.push(handler);
    return trackCleanup(() => {
      const idx = registered.notificationOpenHandlers.indexOf(handler);
      if (idx !== -1) {
        registered.notificationOpenHandlers.splice(idx, 1);
      }
      if (typeof customCleanup === "function") {
        customCleanup();
      }
    });
  });

  const addSettingsScreen = vi.fn((contribution: PluginSettingsScreenContribution<PluginText>) => {
    const screenId = assertPaseoContributionId(contribution.id, "settings screen id");
    if (settingsScreenIds.has(screenId)) {
      throw new Error(`Duplicate settings screen: ${screenId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Invalid settings screen: ${screenId}`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Settings screen ${screenId} is not a component`);
    }
    settingsScreenIds.add(screenId);
    registered.settingsScreens.set(screenId, { ...contribution, id: screenId });
    return trackCleanup(() => {
      settingsScreenIds.delete(screenId);
      registered.settingsScreens.delete(screenId);
    });
  });

  const addScreen = vi.fn((contribution: PluginScreenContribution<PluginText>) => {
    if (typeof contribution !== "object" || contribution === null) {
      throw new Error("addScreen takes { id, title, Component }");
    }
    const normalizedId = assertPaseoContributionId(contribution.id, "screen id");
    if (screenIds.has(normalizedId)) {
      throw new Error(`Duplicate screen: ${normalizedId}`);
    }
    if (!isValidScreenTitle(contribution.title)) {
      throw new Error(
        `Screen ${normalizedId} needs a title: a non-empty string or a function of params`,
      );
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Screen ${normalizedId} is not a component`);
    }
    screenIds.add(normalizedId);
    registered.screens.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      screenIds.delete(normalizedId);
      registered.screens.delete(normalizedId);
    });
  });

  const addSurface = vi.fn((surfaceId: string, Component: ComponentType<PluginSurfaceProps>) => {
    if (!isComponentType(Component)) {
      throw new Error(`Screen ${surfaceId} is not a component`);
    }
    return addScreen({
      id: surfaceId,
      title: surfaceId,
      Component: Component as unknown as PluginScreenContribution<PluginText>["Component"],
    });
  });

  const addSidebarView = vi.fn((contribution: PluginSidebarViewContribution<PluginText>) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "sidebar view id");
    if (sidebarViewIds.has(normalizedId)) {
      throw new Error(`Duplicate sidebar view: ${normalizedId}`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Sidebar view ${normalizedId} is not a component`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Sidebar view ${normalizedId} has no title`);
    }
    sidebarViewIds.add(normalizedId);
    registered.sidebarViews.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      sidebarViewIds.delete(normalizedId);
      registered.sidebarViews.delete(normalizedId);
    });
  });

  function registerSidebarSectionItem(
    section: "header" | "footer",
    contribution: PluginSidebarItemContribution<PluginText>,
    ids: Set<string>,
    store: Map<string, PluginSidebarItemContribution<PluginText>>,
  ): PluginCleanup {
    const normalizedId = assertPaseoContributionId(contribution.id, `sidebar ${section} item id`);
    if (ids.has(normalizedId)) {
      throw new Error(`Duplicate sidebar ${section} item: ${normalizedId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Sidebar item ${normalizedId} has no title`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Sidebar item ${normalizedId} is not a component`);
    }
    ids.add(normalizedId);
    store.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      ids.delete(normalizedId);
      store.delete(normalizedId);
    });
  }

  const addSidebarHeaderItem = vi.fn((contribution: PluginSidebarItemContribution<PluginText>) =>
    registerSidebarSectionItem(
      "header",
      contribution,
      sidebarHeaderItemIds,
      registered.sidebarHeaderItems,
    ),
  );

  const addSidebarFooterItem = vi.fn((contribution: PluginSidebarItemContribution<PluginText>) =>
    registerSidebarSectionItem(
      "footer",
      contribution,
      sidebarFooterItemIds,
      registered.sidebarFooterItems,
    ),
  );

  const addSidebarFooterIcon = vi.fn((contribution: PluginSidebarItemContribution<PluginText>) =>
    registerSidebarSectionItem(
      "footer",
      contribution,
      sidebarFooterItemIds,
      registered.sidebarFooterIcons,
    ),
  );

  const addSidebarItem = vi.fn((contribution: PluginSidebarContribution<PluginText>) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "sidebar item id");
    const surface = assertPaseoContributionId(contribution.surface, "sidebar surface id");
    if (sidebarHeaderItemIds.has(normalizedId)) {
      throw new Error(`Duplicate sidebar header item: ${normalizedId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Sidebar item ${normalizedId} has no title`);
    }
    sidebarHeaderItemIds.add(normalizedId);
    registered.legacySidebarItems.set(normalizedId, {
      ...contribution,
      id: normalizedId,
      surface,
    });
    return trackCleanup(() => {
      sidebarHeaderItemIds.delete(normalizedId);
      registered.legacySidebarItems.delete(normalizedId);
    });
  });

  const addWorkspaceRowBadgeItem = vi.fn(
    (contribution: PluginWorkspaceRowBadgeItemContribution<PluginText>) => {
      const itemId = assertPaseoContributionId(contribution.id, "workspace row badge item id");
      if (workspaceRowBadgeItemIds.has(itemId)) {
        throw new Error(`Duplicate workspace row badge item: ${itemId}`);
      }
      if (!isValidPluginText(contribution.title)) {
        throw new Error(`Workspace row badge item ${itemId} has no title`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Workspace row badge item ${itemId} is not a component`);
      }
      workspaceRowBadgeItemIds.add(itemId);
      registered.workspaceRowBadgeItems.set(itemId, { ...contribution, id: itemId });
      return trackCleanup(() => {
        workspaceRowBadgeItemIds.delete(itemId);
        registered.workspaceRowBadgeItems.delete(itemId);
      });
    },
  );

  const addNewWorkspaceItem = vi.fn(
    (contribution: { id: string; Component: ComponentType<unknown> }) => {
      const normalizedId = assertPaseoContributionId(contribution.id, "New workspace item id");
      if (newWorkspaceItemIds.has(normalizedId)) {
        throw new Error(`Duplicate New workspace item: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`New workspace item ${normalizedId} is not a component`);
      }
      newWorkspaceItemIds.add(normalizedId);
      registered.newWorkspaceItems.set(normalizedId, { ...contribution, id: normalizedId });
      return trackCleanup(() => {
        newWorkspaceItemIds.delete(normalizedId);
        registered.newWorkspaceItems.delete(normalizedId);
      });
    },
  );

  const addComposerItem = vi.fn(
    (contribution: { id: string; Component: ComponentType<unknown> }) => {
      const normalizedId = assertPaseoContributionId(contribution.id, "composer item id");
      if (composerItemIds.has(normalizedId)) {
        throw new Error(`Duplicate composer item: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Composer item ${normalizedId} is not a component`);
      }
      composerItemIds.add(normalizedId);
      registered.composerItems.set(normalizedId, { ...contribution, id: normalizedId });
      return trackCleanup(() => {
        composerItemIds.delete(normalizedId);
        registered.composerItems.delete(normalizedId);
      });
    },
  );

  const addComposerPillItem = vi.fn((contribution: StrictComposerPillItemContribution) => {
    const itemId = assertPaseoContributionId(contribution.id, "composer pill item id");
    if (composerPillItemIds.has(itemId)) {
      throw new Error(`Duplicate composer pill item: ${itemId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Composer pill item ${itemId} has no title`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Composer pill item ${itemId} is not a component`);
    }
    composerPillItemIds.add(itemId);
    registered.composerPillItems.set(itemId, { ...contribution, id: itemId });
    return trackCleanup(() => {
      composerPillItemIds.delete(itemId);
      registered.composerPillItems.delete(itemId);
    });
  });

  function registerPanelEntry(
    kind: "agent" | "workspace",
    contribution:
      | PluginAgentPanelContribution<PluginText>
      | PluginWorkspacePanelContribution<PluginText>,
  ): PluginCleanup {
    const normalizedId = assertPaseoContributionId(contribution.id, "workspace panel id");
    if (workspacePanelIds.has(normalizedId)) {
      throw new Error(`Duplicate workspace panel: ${normalizedId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Workspace panel ${normalizedId} has no title`);
    }
    if (typeof contribution.Component !== "function") {
      throw new Error(`Workspace panel ${normalizedId} is not a component`);
    }
    workspacePanelIds.add(normalizedId);
    if (kind === "agent") {
      registered.agentPanels.set(normalizedId, {
        ...(contribution as PluginAgentPanelContribution<PluginText>),
        id: normalizedId,
      });
      return trackCleanup(() => {
        workspacePanelIds.delete(normalizedId);
        registered.agentPanels.delete(normalizedId);
      });
    }
    registered.workspacePanels.set(normalizedId, {
      ...(contribution as PluginWorkspacePanelContribution<PluginText>),
      id: normalizedId,
    });
    return trackCleanup(() => {
      workspacePanelIds.delete(normalizedId);
      registered.workspacePanels.delete(normalizedId);
    });
  }

  const addAgentPanel = vi.fn((contribution: PluginAgentPanelContribution<PluginText>) =>
    registerPanelEntry("agent", contribution),
  );

  const addWorkspacePanel = vi.fn((input: PluginWorkspacePanelContribution<PluginText>) => {
    if (input.context === "agent") {
      return addAgentPanel(input as unknown as PluginAgentPanelContribution<PluginText>);
    }
    return registerPanelEntry("workspace", input);
  });

  const addFilePanel = vi.fn((contribution: PluginFilePanelContribution<PluginText>) => {
    const panelId = assertPaseoContributionId(contribution.id, "file panel id");
    if (filePanelIds.has(panelId)) {
      throw new Error(`Duplicate file panel: ${panelId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`File panel ${panelId} has no title`);
    }
    if (
      !contribution.files ||
      typeof contribution.files !== "object" ||
      Array.isArray(contribution.files)
    ) {
      throw new Error(`File panel ${panelId} has invalid selector`);
    }
    if (typeof contribution.Component !== "function") {
      throw new Error(`File panel ${panelId} is not a component`);
    }
    filePanelIds.add(panelId);
    registered.filePanels.set(panelId, { ...contribution, id: panelId });
    return trackCleanup(() => {
      filePanelIds.delete(panelId);
      registered.filePanels.delete(panelId);
    });
  });

  const addAction = vi.fn((contribution: StrictActionContribution) => {
    const actionId = assertPaseoBareId(contribution.id, "action id");
    if (actionIds.has(actionId)) {
      throw new Error(`Duplicate action: ${actionId}`);
    }
    if (!isValidPluginText(contribution.title)) {
      throw new Error(`Action ${actionId} has no title`);
    }
    if (!VALID_COMMAND_CONTEXTS.has(contribution.context)) {
      throw new Error(`Action ${actionId} has invalid context`);
    }
    if (contribution.run !== undefined && typeof contribution.run !== "function") {
      throw new Error(`Action ${actionId} run must be a function`);
    }
    actionIds.add(actionId);
    registered.actions.set(actionId, { ...contribution, id: actionId });
    return trackCleanup(() => {
      actionIds.delete(actionId);
      registered.actions.delete(actionId);
    });
  });

  const addKeybinding = vi.fn((contribution: StrictKeybindingContribution) => {
    const action = typeof contribution.action === "string" ? contribution.action.trim() : "";
    if (!actionIds.has(action)) {
      throw new Error(
        `Unknown action "${String(contribution.action)}": add it with client.addAction first`,
      );
    }
    const bindingId =
      contribution.id === undefined ? action : assertPaseoBareId(contribution.id, "keybinding id");
    if (keybindingIds.has(bindingId)) {
      throw new Error(`Duplicate keybinding: ${bindingId}`);
    }
    const combo = typeof contribution.combo === "string" ? contribution.combo.trim() : "";
    if (!combo) {
      throw new Error(`Invalid combo for keybinding ${bindingId}: ${String(contribution.combo)}`);
    }
    keybindingIds.add(bindingId);
    registered.keybindings.set(bindingId, { ...contribution, id: bindingId, action, combo });
    return trackCleanup(() => {
      keybindingIds.delete(bindingId);
      registered.keybindings.delete(bindingId);
    });
  });

  const addCommandCenterItem = vi.fn((contribution: StrictPluginCommandCenterInput) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "Command Center item id");
    if (commandCenterItemIds.has(normalizedId)) {
      throw new Error(`Duplicate Command Center item: ${normalizedId}`);
    }
    if ("action" in contribution) {
      if (["onSelect", "title", "icon", "context"].some((field) => field in contribution)) {
        throw new Error(
          `Command Center item ${normalizedId} runs an action, so it takes its title, icon and context from the action and has no onSelect`,
        );
      }
      const action = typeof contribution.action === "string" ? contribution.action.trim() : "";
      if (!actionIds.has(action)) {
        throw new Error(
          `Unknown action "${String(contribution.action)}": add it with client.addAction first`,
        );
      }
    } else {
      if (!isValidPluginText(contribution.title)) {
        throw new Error(`Command Center item ${normalizedId} has no title`);
      }
      if (!VALID_COMMAND_CONTEXTS.has(contribution.context)) {
        throw new Error(`Command Center item ${normalizedId} has invalid context`);
      }
      if (typeof contribution.onSelect !== "function") {
        throw new Error(`Command Center item ${normalizedId} has no callback`);
      }
    }
    commandCenterItemIds.add(normalizedId);
    registered.commandCenterItems.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      commandCenterItemIds.delete(normalizedId);
      registered.commandCenterItems.delete(normalizedId);
    });
  });

  const addSlashCommand = vi.fn(
    (contribution: PluginClientSlashCommandContribution<PluginText>) => {
      const name = assertPaseoContributionId(contribution.name, "client slash command name");
      if (slashCommandNames.has(name)) {
        throw new Error(`Duplicate client slash command: ${name}`);
      }
      if (!isValidPluginText(contribution.description)) {
        throw new Error(`Client slash command ${name} has no description`);
      }
      if (!VALID_SLASH_CONTEXTS.has(contribution.context)) {
        throw new Error(`Client slash command ${name} has invalid context`);
      }
      if (typeof contribution.onSubmit !== "function") {
        throw new Error(`Client slash command ${name} has no callback`);
      }
      slashCommandNames.add(name);
      registered.slashCommands.set(name, { ...contribution, name });
      return trackCleanup(() => {
        slashCommandNames.delete(name);
        registered.slashCommands.delete(name);
      });
    },
  );

  const addAttachmentSource = vi.fn(
    (contribution: PluginAttachmentSourceContribution<PluginText>) => {
      const normalizedId = assertPaseoContributionId(contribution.id, "attachment source id");
      if (attachmentSourceIds.has(normalizedId)) {
        throw new Error(`Duplicate attachment source: ${normalizedId}`);
      }
      if (!isValidPluginText(contribution.title)) {
        throw new Error(`Attachment source ${normalizedId} has no title`);
      }
      if (!isValidPluginText(contribution.pickerTitle)) {
        throw new Error(`Attachment source ${normalizedId} has no picker title`);
      }
      if (!isValidPluginText(contribution.searchPlaceholder)) {
        throw new Error(`Attachment source ${normalizedId} has no search placeholder`);
      }
      if (
        typeof contribution.search?.name !== "string" ||
        contribution.search.name.trim().length === 0
      ) {
        throw new Error(`Attachment source ${normalizedId} has no search RPC`);
      }
      attachmentSourceIds.add(normalizedId);
      registered.attachmentSources.set(normalizedId, { ...contribution, id: normalizedId });
      return trackCleanup(() => {
        attachmentSourceIds.delete(normalizedId);
        registered.attachmentSources.delete(normalizedId);
      });
    },
  );

  const addTheme = vi.fn((contribution: PluginThemeContribution<PluginText>) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "theme id");
    if (themeIds.has(normalizedId)) {
      throw new Error(`Duplicate theme: ${normalizedId}`);
    }
    themeIds.add(normalizedId);
    registered.themes.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      themeIds.delete(normalizedId);
      registered.themes.delete(normalizedId);
    });
  });

  const addChatFooterItem = vi.fn((contribution: StrictChatFooterItemContribution) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "chat footer item id");
    if (chatFooterItemIds.has(normalizedId)) {
      throw new Error(`Duplicate chat footer item: ${normalizedId}`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Chat footer item ${normalizedId} is not a component`);
    }
    chatFooterItemIds.add(normalizedId);
    registered.chatFooterItems.set(normalizedId, { ...contribution, id: normalizedId });
    return trackCleanup(() => {
      chatFooterItemIds.delete(normalizedId);
      registered.chatFooterItems.delete(normalizedId);
    });
  });

  const addTimelineTransformer = vi.fn((contribution: PluginTimelineTransformerContribution) => {
    const normalizedId = assertPaseoContributionId(contribution.id, "timeline transformer id");
    if (timelineTransformerIds.has(normalizedId)) {
      throw new Error(`Duplicate timeline transformer: ${normalizedId}`);
    }
    if (!contribution.query || typeof contribution.query.itemType !== "string") {
      throw new Error(`Timeline transformer ${normalizedId} has no item type`);
    }
    if (typeof contribution.transform !== "function") {
      throw new Error(`Timeline transformer ${normalizedId} has no transform`);
    }
    if (contribution.id !== normalizedId) {
      throw new Error(`Invalid timeline transformer id: ${contribution.id}`);
    }
    timelineTransformerIds.add(normalizedId);
    registered.timelineTransformers.set(normalizedId, contribution);
    return trackCleanup(() => {
      timelineTransformerIds.delete(normalizedId);
      registered.timelineTransformers.delete(normalizedId);
    });
  });

  const addTimelineRenderer = vi.fn((contribution: PluginTimelineRendererContribution) => {
    const kind = assertPaseoContributionId(contribution.kind, "timeline renderer kind");
    if (!Number.isInteger(contribution.version) || contribution.version < 1) {
      throw new Error(`Timeline renderer ${kind} has invalid version`);
    }
    const rendererId = `${kind}/${contribution.version}`;
    if (timelineRendererIds.has(rendererId)) {
      throw new Error(`Duplicate timeline renderer: ${rendererId}`);
    }
    if (!contribution.schema || typeof contribution.schema.safeParse !== "function") {
      throw new Error(`Timeline renderer ${rendererId} has no schema`);
    }
    if (typeof contribution.Component !== "function") {
      throw new Error(`Timeline renderer ${rendererId} is not a component`);
    }
    timelineRendererIds.add(rendererId);
    registered.timelineRenderers.set(rendererId, { ...contribution, kind });
    return trackCleanup(() => {
      timelineRendererIds.delete(rendererId);
      registered.timelineRenderers.delete(rendererId);
    });
  });

  const addHeaderButton = vi.fn(
    (
      contribution: PluginHeaderButtonContribution<PluginText>,
    ): PluginButtonRegistration<PluginText> => {
      const id = assertPaseoButtonId(contribution.id);
      const workspaceId =
        typeof contribution.workspaceId === "string" ? contribution.workspaceId.trim() : "";
      if (!workspaceId) {
        throw new Error("Plugin button needs a workspace");
      }
      const key = `${id}:${workspaceId}`;
      if (registered.headerButtons.has(key)) {
        throw new Error(`Duplicate plugin button: ${id}`);
      }
      assertValidButton(contribution.button);

      let active = true;
      let storedContribution: PluginHeaderButtonContribution<PluginText> = {
        ...contribution,
        id,
        workspaceId,
      };
      const remove = vi.fn(() => {
        if (!active) return;
        active = false;
        activeCleanups.delete(remove);
        registered.headerButtons.delete(key);
      });
      const update = vi.fn((patch: Partial<PluginButton<PluginText>>) => {
        if (!active) return;
        const nextButton = { ...storedContribution.button, ...patch };
        assertValidButton(nextButton);
        storedContribution = { ...storedContribution, button: nextButton };
        const current = registered.headerButtons.get(key);
        if (current) {
          current.contribution = storedContribution;
        }
      });
      const entry: RegisteredButtonEntry<PluginHeaderButtonContribution<PluginText>> = {
        id,
        workspaceId,
        contribution: storedContribution,
        handle: { update, remove },
      };
      registered.headerButtons.set(key, entry);
      activeCleanups.add(remove);
      return entry.handle;
    },
  );

  const addComposerPill = vi.fn(
    (
      contribution: PluginComposerPillContribution<PluginText>,
    ): PluginButtonRegistration<PluginText> => {
      const agentId = typeof contribution.agentId === "string" ? contribution.agentId.trim() : "";
      if (!agentId) {
        throw new Error("Plugin composer pill needs an agent");
      }
      const id = assertPaseoButtonId(contribution.id);
      const workspaceId =
        typeof contribution.workspaceId === "string" ? contribution.workspaceId.trim() : "";
      if (!workspaceId) {
        throw new Error("Plugin button needs a workspace");
      }
      const key = `${id}:${workspaceId}:${agentId}`;
      if (registered.composerPills.has(key)) {
        throw new Error(`Duplicate plugin button: ${id}`);
      }
      assertValidButton(contribution.button);

      let active = true;
      let storedContribution: PluginComposerPillContribution<PluginText> = {
        ...contribution,
        id,
        workspaceId,
        agentId,
      };
      const remove = vi.fn(() => {
        if (!active) return;
        active = false;
        activeCleanups.delete(remove);
        registered.composerPills.delete(key);
      });
      const update = vi.fn((patch: Partial<PluginButton<PluginText>>) => {
        if (!active) return;
        const nextButton = { ...storedContribution.button, ...patch };
        assertValidButton(nextButton);
        storedContribution = { ...storedContribution, button: nextButton };
        const current = registered.composerPills.get(key);
        if (current) {
          current.contribution = storedContribution;
        }
      });
      const entry: RegisteredButtonEntry<PluginComposerPillContribution<PluginText>> = {
        id,
        workspaceId,
        agentId,
        contribution: storedContribution,
        handle: { update, remove },
      };
      registered.composerPills.set(key, entry);
      activeCleanups.add(remove);
      return entry.handle;
    },
  );

  const defaultI18n: PluginClientContext["i18n"] = overrides.i18n ?? {
    locale: "en",
    t: (_messages, key, ..._args) => String(key),
  };

  const client = {
    i18n: defaultI18n,
    paseo: (overrides.paseo ?? {}) as PluginClientContext["paseo"],
    rpc: rpcSpy as unknown as PluginClientContext["rpc"],
    openScreen: openScreenSpy as unknown as PluginClientContext["openScreen"],
    openSettings: openSettingsSpy as unknown as PluginClientContext["openSettings"],
    openSurface: openSurfaceSpy as unknown as PluginClientContext["openSurface"],
    openPanel: openPanelSpy as unknown as PluginClientContext["openPanel"],
    composers: composersSpy as unknown as PluginClientContext["composers"],
    playAudio: playAudioSpy as unknown as PluginClientContext["playAudio"],
    subscribe: subscribeSpy as unknown as PluginClientContext["subscribe"],
    onNotificationOpen:
      onNotificationOpenSpy as unknown as PluginClientContext["onNotificationOpen"],
    addSettingsScreen:
      addSettingsScreen as unknown as StrictPluginClientContext["addSettingsScreen"],
    addScreen: addScreen as unknown as StrictPluginClientContext["addScreen"],
    addSurface: addSurface as unknown as StrictPluginClientContext["addSurface"],
    addSidebarView: addSidebarView as unknown as StrictPluginClientContext["addSidebarView"],
    addSidebarItem: addSidebarItem as unknown as StrictPluginClientContext["addSidebarItem"],
    addSidebarHeaderItem:
      addSidebarHeaderItem as unknown as StrictPluginClientContext["addSidebarHeaderItem"],
    addSidebarFooterItem:
      addSidebarFooterItem as unknown as StrictPluginClientContext["addSidebarFooterItem"],
    addSidebarFooterIcon:
      addSidebarFooterIcon as unknown as StrictPluginClientContext["addSidebarFooterIcon"],
    addWorkspaceRowBadgeItem:
      addWorkspaceRowBadgeItem as unknown as StrictPluginClientContext["addWorkspaceRowBadgeItem"],
    addNewWorkspaceItem:
      addNewWorkspaceItem as unknown as StrictPluginClientContext["addNewWorkspaceItem"],
    addComposerItem: addComposerItem as unknown as StrictPluginClientContext["addComposerItem"],
    addComposerPillItem:
      addComposerPillItem as unknown as StrictPluginClientContext["addComposerPillItem"],
    addWorkspacePanel:
      addWorkspacePanel as unknown as StrictPluginClientContext["addWorkspacePanel"],
    addAgentPanel: addAgentPanel as unknown as StrictPluginClientContext["addAgentPanel"],
    addFilePanel: addFilePanel as unknown as StrictPluginClientContext["addFilePanel"],
    addCommandCenterItem:
      addCommandCenterItem as unknown as StrictPluginClientContext["addCommandCenterItem"],
    addSlashCommand: addSlashCommand as unknown as StrictPluginClientContext["addSlashCommand"],
    addAttachmentSource:
      addAttachmentSource as unknown as StrictPluginClientContext["addAttachmentSource"],
    addTheme: addTheme as unknown as StrictPluginClientContext["addTheme"],
    addChatFooterItem:
      addChatFooterItem as unknown as StrictPluginClientContext["addChatFooterItem"],
    addTimelineTransformer:
      addTimelineTransformer as unknown as StrictPluginClientContext["addTimelineTransformer"],
    addTimelineRenderer:
      addTimelineRenderer as unknown as StrictPluginClientContext["addTimelineRenderer"],
    addHeaderButton: addHeaderButton as unknown as StrictPluginClientContext["addHeaderButton"],
    addComposerPill: addComposerPill as unknown as StrictPluginClientContext["addComposerPill"],
    addAction: addAction as unknown as StrictPluginClientContext["addAction"],
    addKeybinding: addKeybinding as unknown as StrictPluginClientContext["addKeybinding"],
  } satisfies StrictPluginClientContext;

  const cleanupAll = () => {
    for (const cleanup of Array.from(activeCleanups)) {
      cleanup();
    }
  };

  return {
    client,
    registered,
    spies: {
      rpc: rpcSpy,
      openScreen: openScreenSpy,
      openSettings: openSettingsSpy,
      openSurface: openSurfaceSpy,
      openPanel: openPanelSpy,
      composers: composersSpy,
      playAudio: playAudioSpy,
      subscribe: subscribeSpy,
      onNotificationOpen: onNotificationOpenSpy,
      addSettingsScreen,
      addScreen,
      addSurface,
      addSidebarView,
      addSidebarItem,
      addSidebarHeaderItem,
      addSidebarFooterItem,
      addSidebarFooterIcon,
      addWorkspaceRowBadgeItem,
      addNewWorkspaceItem,
      addComposerItem,
      addComposerPillItem,
      addWorkspacePanel,
      addAgentPanel,
      addFilePanel,
      addCommandCenterItem,
      addSlashCommand,
      addAttachmentSource,
      addTheme,
      addChatFooterItem,
      addTimelineTransformer,
      addTimelineRenderer,
      addHeaderButton,
      addComposerPill,
      addAction,
      addKeybinding,
    },
    cleanupAll,
  };
}
