import { describe, expect, it } from "vitest";
import {
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  cloneDefaultHostNamingSettings,
  extractTemplateVariables,
  isInternalNamingAgent,
  MAX_EXPLICIT_AGENT_TITLE_CHARS,
  NAMING_PRESETS,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  sanitizeGeneratedTitle,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_NAMING_META_KEY,
  templateUsesOwnershipVars,
  WORKSPACE_TITLE_HARD_CHARS,
} from "../shared/naming.js";

describe("shared/naming rule engine", () => {
  it("extracts deterministic variables and semantic slots accurately", () => {
    const pureDet = extractTemplateVariables("[{owner}] {project} · {branch} ({date})");
    expect(pureDet.requiresLlm).toBe(false);
    expect(pureDet.deterministicKeys).toEqual(["owner", "project", "branch", "date"]);
    expect(pureDet.semanticSlots).toEqual([]);

    const mixed = extractTemplateVariables("[{team}] {module} · {action} [{unknown}]");
    expect(mixed.requiresLlm).toBe(true);
    expect(mixed.deterministicKeys).toEqual(["team"]);
    expect(mixed.semanticSlots).toEqual(["module", "action"]);
    expect(mixed.unknownKeys).toEqual(["unknown"]);

    expect(templateUsesOwnershipVars("[{owner}] {action}")).toBe(true);
    expect(templateUsesOwnershipVars("[{team}] {module}")).toBe(true);
    expect(templateUsesOwnershipVars("{issue} {action}")).toBe(false);
  });

  it("cleans missing bracketed segments, dangling separators, quotes, and newlines", () => {
    expect(
      renderNamingTemplate(
        "[{owner}] {module} · {action}",
        {
          owner: null,
          module: "",
          action: '  "修复 OAuth 回调超时。"\n',
        },
        "workspace",
      ),
    ).toBe("修复 OAuth 回调超时");

    expect(
      renderNamingTemplate(
        "[{team}] {module} · {action}",
        {
          team: "be",
          module: null,
          action: "添加 Redis 幂等锁！",
        },
        "workspace",
      ),
    ).toBe("[be] 添加 Redis 幂等锁");

    expect(
      renderNamingTemplate(
        "({issue}) {type}: {action} - {summary}",
        {
          issue: null,
          type: null,
          action: "Fix login redirect",
          summary: null,
        },
        "workspace",
      ),
    ).toBe("Fix login redirect");

    expect(
      renderNamingTemplate(
        "[{owner} · {team}] {action}",
        {
          owner: "Alice",
          team: null,
          action: "优化缓存失效逻辑",
        },
        "workspace",
      ),
    ).toBe("[Alice] 优化缓存失效逻辑");

    expect(
      sanitizeGeneratedTitle('  「"Fix /auth/callback race condition?"」  ', "workspace"),
    ).toBe("Fix /auth/callback race condition");
  });

  it("enforces workspace soft/hard limits and agent 200-char protocol limit", () => {
    const longAction =
      "实现一个非常复杂且冗长的跨主机分布式工作区状态同步与自动重连恢复调度机制以支持多团队高并发协同开发任务";
    const wsTitle = renderNamingTemplate(
      "[{owner}] {action}",
      { owner: "Alice", action: longAction },
      "workspace",
    );
    expect(Array.from(wsTitle).length).toBeLessThanOrEqual(WORKSPACE_TITLE_HARD_CHARS);
    expect(wsTitle.startsWith("[Alice] ")).toBe(true);

    const veryLongAgent = "A".repeat(260);
    const agTitle = renderNamingTemplate(
      "[{role}] {action}",
      { role: "architect", action: veryLongAgent },
      "agent",
    );
    expect(Array.from(agTitle).length).toBeLessThanOrEqual(MAX_EXPLICIT_AGENT_TITLE_CHARS);
    expect(agTitle.startsWith("[architect] ")).toBe(true);
  });

  it("resolves host, project override, and agent workspace-inheritance precedence", () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.language = "zh-CN";
    settings.workspace.template = "[{owner}] {action}";
    settings.workspace.extraInstructions = "Keep module names uppercase";
    settings.agent.inheritWorkspaceRule = true;
    settings.projectOverrides.push({
      id: "ovr-1",
      projectId: "proj-storefront",
      projectName: "acme/storefront",
      rootPath: "/srv/acme/storefront",
      enabled: true,
      language: "en",
      modelOverride: { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: null },
      workspace: {
        enabled: true,
        language: "inherit",
        presetId: "issue_action",
        template: NAMING_PRESETS.issue_action.template,
        extraInstructions: "Prefix with ticket number",
      },
      agent: {
        enabled: null,
        inheritWorkspaceRule: false,
        language: "auto",
        presetId: "role_action",
        template: "[{role}] {module} · {action}",
        extraInstructions: null,
        includeSubagents: true,
      },
    });

    const defaultWs = resolveEffectiveNamingRule(settings, "workspace", {
      projectId: "proj-other",
    });
    expect(defaultWs.language).toBe("zh-CN");
    expect(defaultWs.template).toBe("[{owner}] {action}");

    const defaultAgent = resolveEffectiveNamingRule(settings, "agent", {
      projectId: "proj-other",
    });
    expect(defaultAgent.inheritedFromWorkspace).toBe(true);
    expect(defaultAgent.template).toBe("[{owner}] {action}");
    expect(defaultAgent.extraInstructions).toBe("Keep module names uppercase");

    const overriddenWs = resolveEffectiveNamingRule(settings, "workspace", {
      rootPath: "/srv/acme/storefront/",
    });
    expect(overriddenWs.matchedOverrideId).toBe("ovr-1");
    expect(overriddenWs.language).toBe("en");
    expect(overriddenWs.template).toBe("{issue} {action}");
    expect(overriddenWs.modelOverride).toEqual({
      provider: "codex",
      model: "gpt-5.4-mini",
      thinkingOptionId: null,
    });

    const overriddenAgent = resolveEffectiveNamingRule(settings, "agent", {
      projectName: "acme/storefront",
    });
    expect(overriddenAgent.inheritedFromWorkspace).toBe(false);
    expect(overriddenAgent.language).toBe("auto");
    expect(overriddenAgent.template).toBe("[{role}] {module} · {action}");
    expect(overriddenAgent.includeSubagents).toBe(true);
  });

  it("rerenders ownership prefix with zero LLM when unlocked and slots exist", () => {
    const unlockedMeta = {
      status: "named" as const,
      locked: false,
      appliedTitle: "[Alice] 修复登录超时",
      ruleDigest: "abc",
      slots: { action: "修复登录超时" },
      sourceKind: "llm" as const,
      namedAt: "2026-12-02T00:00:00.000Z",
    };
    const rerendered = rerenderTitleForOwnershipChange({
      template: "[{owner}] {action}",
      namingMeta: unlockedMeta,
      nextValues: { owner: "Bob", ownerId: "bob", team: "be" },
      target: "workspace",
    });
    expect(rerendered).toBe("[Bob] 修复登录超时");

    const lockedMeta = {
      ...unlockedMeta,
      status: "manual_locked" as const,
      locked: true,
      lockedReason: "manual_rename" as const,
    };
    expect(
      rerenderTitleForOwnershipChange({
        template: "[{owner}] {action}",
        namingMeta: lockedMeta,
        nextValues: { owner: "Bob" },
        target: "workspace",
      }),
    ).toBeNull();
  });

  it("builds minimal schema/prompt, parses fenced JSON, and produces deterministic fallback", () => {
    const schema = buildNamingOutputSchema(["action", "type"]);
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["action", "type"],
    });

    const prompt = buildNamingExtractionPrompt({
      target: "workspace",
      language: "zh-CN",
      requiredSlots: ["action"],
      promptText: "Fix OAuth callback timeout when token=sk-secret123456789012",
      ownerName: "Alice",
    });
    expect(prompt).toContain("zh-CN");
    expect(prompt).toContain("[REDACTED_KEY]");

    const parsed = parseStructuredSemanticSlots(
      '```json\n{"action": "「修复 OAuth 回调超时。」"}\n```',
      ["action"],
    );
    expect(parsed).toEqual({ action: "修复 OAuth 回调超时" });

    const fallback = buildFallbackSemanticSlots(
      {
        issueTitle: "Fix OAuth callback timeout when refreshing JWT.",
        branch: "fix/oauth-callback",
      },
      "zh-CN",
    );
    expect(fallback.action).toBe("Fix OAuth callback timeout when refreshing JWT");
    expect(fallback.type).toBe("修复");
  });

  it("resolves metadata-only agent title fallback and identifies internal naming agents", () => {
    const meta = {
      [TEAM_COLLAB_NAMING_META_KEY]: {
        status: "named",
        locked: false,
        appliedTitle: "[architect] 梳理命名模块边界",
        delivery: "metadata_only",
        displayTitle: "[architect] 梳理命名模块边界",
        namedAt: "2026-12-02T00:00:00.000Z",
      },
    };
    expect(resolveEffectiveAgentTitle("Raw native title", meta)).toBe(
      "[architect] 梳理命名模块边界",
    );
    expect(parseEntityNamingMetadata(meta)?.delivery).toBe("metadata_only");

    expect(
      isInternalNamingAgent({
        labels: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE },
      }),
    ).toBe(true);
    expect(
      isInternalNamingAgent({
        metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE },
      }),
    ).toBe(true);
    expect(isInternalNamingAgent({ labels: {}, metadata: {} })).toBe(false);
  });

  it("preserves technical separators inside variable values and trims multiple semantic slots cleanly", () => {
    const renderedUrlAndBranch = renderNamingTemplate(
      "[{team}] {branch} · {action}",
      {
        team: null,
        branch: "feat/oauth--v2",
        action: "Fix https://auth.io --strict",
      },
      "workspace",
    );
    expect(renderedUrlAndBranch).toBe("feat/oauth--v2 · Fix https://auth.io --strict");

    const multiSlotTrimmed = renderNamingTemplate(
      "[{owner}] {module} · {action} — {summary}",
      {
        owner: "Alice",
        module: "AuthenticationGateway",
        action: "修复长时间未释放连接导致的回调阻塞问题",
        summary: "重构令牌刷新队列与重试退避机制并补充完整遥测监控指标",
      },
      "workspace",
    );
    expect(multiSlotTrimmed.length).toBeGreaterThan(0);
    expect(multiSlotTrimmed).toContain("[Alice]");
  });
});
