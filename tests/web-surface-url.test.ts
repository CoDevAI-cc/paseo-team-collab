// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import enMessages from "../client/locales/en.json";
import zhMessages from "../client/locales/zh-CN.json";
import { teamCollabSettings, TeamCollabSettingsSchema } from "../shared/contracts.js";
import {
  buildPluginSurfaceWebUrl,
  DEFAULT_PLUGIN_WEB_BASE_URL,
  isDesktopAppShell,
  isValidPluginWebBaseUrl,
  normalizePluginWebBaseUrl,
  shouldShowOpenInBrowserButton,
  validatePluginWebBaseUrl,
} from "../shared/web-surface-url.js";

describe("shared/web-surface-url", () => {
  it("falls back to default local base URL for empty or omitted input", () => {
    expect(validatePluginWebBaseUrl("")).toEqual({
      ok: true,
      value: DEFAULT_PLUGIN_WEB_BASE_URL,
      isDefault: true,
    });
    expect(validatePluginWebBaseUrl("   ")).toEqual({
      ok: true,
      value: DEFAULT_PLUGIN_WEB_BASE_URL,
      isDefault: true,
    });
    expect(normalizePluginWebBaseUrl(undefined)).toBe(DEFAULT_PLUGIN_WEB_BASE_URL);
    expect(normalizePluginWebBaseUrl(null)).toBe(DEFAULT_PLUGIN_WEB_BASE_URL);
  });

  it("normalizes trailing slashes for valid http and https base URLs", () => {
    expect(normalizePluginWebBaseUrl("http://127.0.0.1:6767/")).toBe("http://127.0.0.1:6767");
    expect(normalizePluginWebBaseUrl("https://example.com/paseo///")).toBe(
      "https://example.com/paseo",
    );
    expect(isValidPluginWebBaseUrl("https://paseo.internal:8443/app/")).toBe(true);
  });

  it("rejects dangerous protocols, credentials, query/hash, and malformed URLs", () => {
    expect(validatePluginWebBaseUrl("javascript:alert(1)")).toEqual({
      ok: false,
      error: "disallowed_protocol",
    });
    expect(validatePluginWebBaseUrl("data:text/html,<script>alert(1)</script>")).toEqual({
      ok: false,
      error: "disallowed_protocol",
    });
    expect(validatePluginWebBaseUrl("vbscript:msgbox(1)")).toEqual({
      ok: false,
      error: "disallowed_protocol",
    });
    expect(validatePluginWebBaseUrl("file:///etc/passwd")).toEqual({
      ok: false,
      error: "disallowed_protocol",
    });
    expect(validatePluginWebBaseUrl("https://user:pass@example.com")).toEqual({
      ok: false,
      error: "embedded_credentials",
    });
    expect(validatePluginWebBaseUrl("https://token@example.com")).toEqual({
      ok: false,
      error: "embedded_credentials",
    });
    expect(validatePluginWebBaseUrl("https://example.com?redirect=https://evil.test")).toEqual({
      ok: false,
      error: "query_or_hash",
    });
    expect(validatePluginWebBaseUrl("https://example.com/#section")).toEqual({
      ok: false,
      error: "query_or_hash",
    });
    expect(validatePluginWebBaseUrl("not-a-url")).toEqual({
      ok: false,
      error: "invalid_url",
    });
    expect(validatePluginWebBaseUrl("https://example.com\\evil")).toEqual({
      ok: false,
      error: "invalid_url",
    });
    expect(validatePluginWebBaseUrl("https://example.com?")).toEqual({
      ok: false,
      error: "query_or_hash",
    });
    expect(validatePluginWebBaseUrl("https://example.com#")).toEqual({
      ok: false,
      error: "query_or_hash",
    });
    expect(validatePluginWebBaseUrl("https://example.com//evil.test")).toEqual({
      ok: false,
      error: "invalid_url",
    });
    expect(validatePluginWebBaseUrl("https://example.com/a/../b")).toEqual({
      ok: false,
      error: "invalid_url",
    });
    expect(validatePluginWebBaseUrl("https://example.com/a/./b")).toEqual({
      ok: false,
      error: "invalid_url",
    });
    expect(validatePluginWebBaseUrl("https://example.com/..")).toEqual({
      ok: false,
      error: "invalid_url",
    });
  });

  it("builds encoded plugin surface URLs with param.* query parameters", () => {
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com/sub///",
        serverId: "host-alpha/1",
        surfaceId: "team-collab-bot-tasks",
        params: {
          hostId: "host alpha/1",
          botId: "bot 1&2",
          direction: "outbound",
          empty: "   ",
          missing: undefined,
        },
      }),
    ).toBe(
      "https://example.com/sub/h/host-alpha%2F1/plugin/team-collab/surface/team-collab-bot-tasks?param.hostId=host+alpha%2F1&param.botId=bot+1%262&param.direction=outbound",
    );

    expect(
      buildPluginSurfaceWebUrl({
        serverId: "srv-01",
        surfaceId: "team-collab-bot-graph",
        params: {
          tab: "topology",
          viewMode: "office",
          "invalid key": "ignored",
        },
      }),
    ).toBe(
      `${DEFAULT_PLUGIN_WEB_BASE_URL}/h/srv-01/plugin/team-collab/surface/team-collab-bot-graph?param.tab=topology&param.viewMode=office`,
    );
  });

  it("returns null when baseUrl is invalid, serverId is missing, or surfaceId is invalid", () => {
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "javascript:alert(1)",
        serverId: "srv-01",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "   ",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "srv-01",
        surfaceId: "../evil",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: ".",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "..",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "srv\u0000id",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "srv\\evil",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
    expect(
      buildPluginSurfaceWebUrl({
        baseUrl: "https://example.com",
        serverId: "host alpha/1",
        surfaceId: "team-collab-bot-tasks",
      }),
    ).toBeNull();
  });

  describe("isDesktopAppShell & shouldShowOpenInBrowserButton", () => {
    const savedWindow = Reflect.get(globalThis, "window");
    const savedNavigator = Reflect.get(globalThis, "navigator");
    const savedLocation = Reflect.get(globalThis, "location");
    const savedTauri = Reflect.get(globalThis, "__TAURI__");
    const savedTauriInternals = Reflect.get(globalThis, "__TAURI_INTERNALS__");
    const savedElectron = process.versions?.electron;

    function restoreProp(target: object, key: PropertyKey, value: unknown) {
      if (value === undefined) {
        delete (target as Record<PropertyKey, unknown>)[key];
      } else {
        Object.defineProperty(target, key, {
          value,
          configurable: true,
          writable: true,
        });
      }
    }

    afterEach(() => {
      restoreProp(globalThis, "window", savedWindow);
      restoreProp(globalThis, "navigator", savedNavigator);
      restoreProp(globalThis, "location", savedLocation);
      restoreProp(globalThis, "__TAURI__", savedTauri);
      restoreProp(globalThis, "__TAURI_INTERNALS__", savedTauriInternals);
      if (process.versions) {
        restoreProp(process.versions, "electron", savedElectron);
      }
    });

    it("detects Tauri, Electron, and non-http(s) shells safely", () => {
      expect(isDesktopAppShell()).toBe(false);

      Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
        value: {},
        configurable: true,
        writable: true,
      });
      expect(isDesktopAppShell()).toBe(true);
      delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;

      Object.defineProperty(globalThis, "window", {
        value: { __TAURI__: {} },
        configurable: true,
        writable: true,
      });
      expect(isDesktopAppShell()).toBe(true);
      restoreProp(globalThis, "window", savedWindow);

      Object.defineProperty(process.versions, "electron", {
        value: "33.0.0",
        configurable: true,
        writable: true,
      });
      expect(isDesktopAppShell()).toBe(true);
      restoreProp(process.versions, "electron", savedElectron);

      Object.defineProperty(globalThis, "navigator", {
        value: { userAgent: "Mozilla/5.0 Electron/33.0.0" },
        configurable: true,
        writable: true,
      });
      expect(isDesktopAppShell()).toBe(true);
      restoreProp(globalThis, "navigator", savedNavigator);

      Object.defineProperty(globalThis, "location", {
        value: { protocol: "file:", origin: "null" },
        configurable: true,
        writable: true,
      });
      expect(isDesktopAppShell()).toBe(true);
    });

    it("applies visibility rules across mobile, desktop shells, and regular browsers", () => {
      const targetUrl =
        "http://127.0.0.1:6767/h/srv-01/plugin/team-collab/surface/team-collab-bot-graph";

      // Missing URL always hides button
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "ios",
          url: null,
          hasConfiguredWebBaseUrl: true,
          isDesktopShell: true,
        }),
      ).toBe(false);

      // Mobile native without config -> true
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "ios",
          url: targetUrl,
          hasConfiguredWebBaseUrl: false,
          isDesktopShell: false,
        }),
      ).toBe(true);
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "android",
          url: targetUrl,
          hasConfiguredWebBaseUrl: false,
          isDesktopShell: false,
        }),
      ).toBe(true);

      // Desktop shells (Electron / Tauri / file:) without config -> true
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "web",
          url: targetUrl,
          hasConfiguredWebBaseUrl: false,
          isDesktopShell: true,
        }),
      ).toBe(true);

      // Regular browser without config -> false
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "web",
          url: targetUrl,
          hasConfiguredWebBaseUrl: false,
          isDesktopShell: false,
          currentOrigin: "http://127.0.0.1:4179",
        }),
      ).toBe(false);

      // Regular browser with same-origin config -> false
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "web",
          url: targetUrl,
          hasConfiguredWebBaseUrl: true,
          isDesktopShell: false,
          currentOrigin: "http://127.0.0.1:6767",
        }),
      ).toBe(false);

      // Regular browser with cross-origin config -> true
      expect(
        shouldShowOpenInBrowserButton({
          platformOs: "web",
          url: targetUrl,
          hasConfiguredWebBaseUrl: true,
          isDesktopShell: false,
          currentOrigin: "http://127.0.0.1:4179",
        }),
      ).toBe(true);
    });
  });

  it("keeps TeamCollabSettingsSchema at v1 with safe optional webBaseUrl parsing", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(TeamCollabSettingsSchema.parse({}).webBaseUrl).toBeUndefined();
    expect(TeamCollabSettingsSchema.parse({ webBaseUrl: "" }).webBaseUrl).toBe("");
    expect(
      TeamCollabSettingsSchema.parse({ webBaseUrl: "https://example.com/base/" }).webBaseUrl,
    ).toBe("https://example.com/base/");
    expect(
      normalizePluginWebBaseUrl(
        TeamCollabSettingsSchema.parse({ webBaseUrl: "https://example.com/base/" }).webBaseUrl,
      ),
    ).toBe("https://example.com/base");
    expect(
      TeamCollabSettingsSchema.parse({ webBaseUrl: "javascript:alert(1)" }).webBaseUrl,
    ).toBeUndefined();
    expect(
      TeamCollabSettingsSchema.parse({ webBaseUrl: "https://user:pass@example.com" }).webBaseUrl,
    ).toBeUndefined();
  });

  it("maintains symmetric EN/ZH i18n keys without leakage for privacy and open-in-browser copy", () => {
    const cjkRe = /[\u4e00-\u9fff]/;
    const forbiddenZhTermRe = /\b(?:Bot|Owner|Agent|P0|P1)\b/;

    const pairs: Array<[string, string, string]> = [
      [
        "settings.policyOfficeSharePresenceHint",
        enMessages.settings.policyOfficeSharePresenceHint,
        zhMessages.settings.policyOfficeSharePresenceHint,
      ],
      [
        "settings.policyWebBaseUrl",
        enMessages.settings.policyWebBaseUrl,
        zhMessages.settings.policyWebBaseUrl,
      ],
      [
        "settings.policyWebBaseUrlHint",
        enMessages.settings.policyWebBaseUrlHint,
        zhMessages.settings.policyWebBaseUrlHint,
      ],
      [
        "settings.policyWebBaseUrlPlaceholder",
        enMessages.settings.policyWebBaseUrlPlaceholder,
        zhMessages.settings.policyWebBaseUrlPlaceholder,
      ],
      [
        "settings.validationWebBaseUrlInvalid",
        enMessages.settings.validationWebBaseUrlInvalid,
        zhMessages.settings.validationWebBaseUrlInvalid,
      ],
      [
        "settings.validationWebBaseUrlProtocol",
        enMessages.settings.validationWebBaseUrlProtocol,
        zhMessages.settings.validationWebBaseUrlProtocol,
      ],
      [
        "settings.validationWebBaseUrlCredentials",
        enMessages.settings.validationWebBaseUrlCredentials,
        zhMessages.settings.validationWebBaseUrlCredentials,
      ],
      [
        "settings.validationWebBaseUrlQueryOrHash",
        enMessages.settings.validationWebBaseUrlQueryOrHash,
        zhMessages.settings.validationWebBaseUrlQueryOrHash,
      ],
      [
        "bots.openInBrowserAction",
        enMessages.bots.openInBrowserAction,
        zhMessages.bots.openInBrowserAction,
      ],
      [
        "botGraph.openInBrowserAction",
        enMessages.botGraph.openInBrowserAction,
        zhMessages.botGraph.openInBrowserAction,
      ],
    ];

    for (const [label, enVal, zhVal] of pairs) {
      expect(typeof enVal, `en ${label}`).toBe("string");
      expect(typeof zhVal, `zh ${label}`).toBe("string");
      expect(enVal.length, `en ${label} non-empty`).toBeGreaterThan(0);
      expect(zhVal.length, `zh ${label} non-empty`).toBeGreaterThan(0);
      expect(cjkRe.test(enVal), `en ${label} must not contain CJK`).toBe(false);
      expect(forbiddenZhTermRe.test(zhVal), `zh ${label} must not mix forbidden EN terms`).toBe(
        false,
      );
    }

    expect(zhMessages.settings.policyOfficeSharePresenceHint).toBe(
      "关闭后，同主机成员彼此将看不到闭门忙碌占位。",
    );
  });
});
