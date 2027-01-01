// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadHubCredentials,
  resolveHubCredentialFilePath,
  toHubIdentitySummary,
} from "../server/hub-credentials.js";

describe("hub-credentials lazy loader", () => {
  let tmpDir: string;
  let origCredEnv: string | undefined;
  let origHubUrlEnv: string | undefined;

  const FAKE_CREDENTIAL = "cdah_env_test_placeholder_0001";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-cred-"));
    origCredEnv = process.env.CDAH_ENV_CREDENTIAL;
    origHubUrlEnv = process.env.CDAH_HUB_URL;
    delete process.env.CDAH_ENV_CREDENTIAL;
    delete process.env.CDAH_HUB_URL;
  });

  afterEach(() => {
    if (origCredEnv === undefined) {
      delete process.env.CDAH_ENV_CREDENTIAL;
    } else {
      process.env.CDAH_ENV_CREDENTIAL = origCredEnv;
    }
    if (origHubUrlEnv === undefined) {
      delete process.env.CDAH_HUB_URL;
    } else {
      process.env.CDAH_HUB_URL = origHubUrlEnv;
    }
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeCredFile(content: unknown, fileName = "env-credential.json"): string {
    const filePath = path.join(tmpDir, fileName);
    fs.writeFileSync(filePath, JSON.stringify(content), "utf8");
    process.env.CDAH_ENV_CREDENTIAL = filePath;
    return filePath;
  }

  function writeRawCredFile(raw: string, fileName = "env-credential.json"): string {
    const filePath = path.join(tmpDir, fileName);
    fs.writeFileSync(filePath, raw, "utf8");
    process.env.CDAH_ENV_CREDENTIAL = filePath;
    return filePath;
  }

  it("resolves default path under homedir and returns file_missing when absent", () => {
    vi.spyOn(os, "homedir").mockReturnValue(tmpDir);
    const expected = path.join(tmpDir, ".cdah", "env-credential.json");
    expect(resolveHubCredentialFilePath()).toBe(expected);
    expect(loadHubCredentials()).toEqual({ ok: false, reason: "file_missing" });
  });

  it("loads valid credential file via CDAH_ENV_CREDENTIAL override and strips trailing slash", () => {
    const filePath = writeCredFile({
      hubUrl: "https://hub.example.test///",
      envCredential: FAKE_CREDENTIAL,
      envId: 7,
      envSlug: "dev-mac",
      envName: "Dev Mac",
      channelMode: "cdah",
      joinedAt: "2026-12-20T00:00:00.000Z",
    });

    expect(resolveHubCredentialFilePath()).toBe(filePath);
    const result = loadHubCredentials();
    expect(result).toEqual({
      ok: true,
      hub: {
        hubUrl: "https://hub.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 7,
        envSlug: "dev-mac",
      },
    });
  });

  it("applies CDAH_HUB_URL override and rejects invalid override URLs", () => {
    writeCredFile({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 12,
      envSlug: "dev-box",
    });

    process.env.CDAH_HUB_URL = "http://127.0.0.1:8080/";
    expect(loadHubCredentials()).toEqual({
      ok: true,
      hub: {
        hubUrl: "http://127.0.0.1:8080",
        envCredential: FAKE_CREDENTIAL,
        envId: 12,
        envSlug: "dev-box",
      },
    });

    process.env.CDAH_HUB_URL = "https://user:pass@hub.override.test";
    expect(loadHubCredentials()).toEqual({ ok: false, reason: "invalid_hub_url" });
  });

  it("re-reads file on every call without caching", () => {
    const filePath = writeCredFile({
      hubUrl: "https://hub-a.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 1,
      envSlug: "env-a",
    });
    expect(loadHubCredentials()).toMatchObject({
      ok: true,
      hub: { envId: 1, envSlug: "env-a", hubUrl: "https://hub-a.example.test" },
    });

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        hubUrl: "https://hub-b.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 2,
        envSlug: "env-b",
      }),
      "utf8",
    );
    expect(loadHubCredentials()).toMatchObject({
      ok: true,
      hub: { envId: 2, envSlug: "env-b", hubUrl: "https://hub-b.example.test" },
    });
  });

  it("returns invalid_json on malformed JSON", () => {
    writeRawCredFile("{not json");
    expect(loadHubCredentials()).toEqual({ ok: false, reason: "invalid_json" });
  });

  it("normalizes pure-digit string envId to a positive integer", () => {
    writeCredFile({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: "42",
      envSlug: "node-42",
    });
    expect(loadHubCredentials()).toEqual({
      ok: true,
      hub: {
        hubUrl: "https://hub.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 42,
        envSlug: "node-42",
      },
    });
  });

  it("returns invalid_shape for non-objects, missing fields, bad credential prefix, bad envId, or bad envSlug", () => {
    const base = {
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 5,
      envSlug: "dev-1",
    };

    const cases: unknown[] = [
      null,
      [],
      "text",
      { ...base, hubUrl: undefined },
      { ...base, hubUrl: "   " },
      { ...base, envCredential: undefined },
      { ...base, envCredential: "sk-not-env-token" },
      { ...base, envCredential: "cdah_env_" },
      { ...base, envCredential: "cdah_env_has space" },
      { ...base, envId: undefined },
      { ...base, envId: 0 },
      { ...base, envId: -1 },
      { ...base, envId: 1.5 },
      { ...base, envId: "abc" },
      { ...base, envId: "0" },
      { ...base, envSlug: "" },
      { ...base, envSlug: "   " },
      { ...base, envSlug: "a".repeat(65) },
    ];

    for (const payload of cases) {
      writeCredFile(payload);
      expect(loadHubCredentials()).toEqual({ ok: false, reason: "invalid_shape" });
    }
  });

  it("returns invalid_hub_url for disallowed schemes, userinfo, query, hash, or unparseable URLs", () => {
    const badUrls = [
      "ftp://hub.example.test",
      "file:///etc/passwd",
      "https://user:pass@hub.example.test",
      "https://user@hub.example.test",
      "https://hub.example.test?foo=bar",
      "https://hub.example.test?",
      "https://hub.example.test#frag",
      "https://hub.example.test#",
      "not-a-url",
    ];

    for (const hubUrl of badUrls) {
      writeCredFile({
        hubUrl,
        envCredential: FAKE_CREDENTIAL,
        envId: 5,
        envSlug: "dev-1",
      });
      expect(loadHubCredentials()).toEqual({ ok: false, reason: "invalid_hub_url" });
    }
  });

  it("strips envCredential in toHubIdentitySummary", () => {
    const summary = toHubIdentitySummary({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 9,
      envSlug: "node-9",
    });
    expect(summary).toEqual({
      hubUrl: "https://hub.example.test",
      envId: 9,
      envSlug: "node-9",
    });
    expect(JSON.stringify(summary)).not.toContain(FAKE_CREDENTIAL);
    expect("envCredential" in summary).toBe(false);
  });

  it("parses optional hubUserId, ownerUserId, and ownerMemberId without affecting legacy files", () => {
    writeCredFile({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 10,
      envSlug: "dev-10",
      hubUserId: 42,
      ownerMemberId: " Alice ",
    });
    expect(loadHubCredentials()).toEqual({
      ok: true,
      hub: {
        hubUrl: "https://hub.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 10,
        envSlug: "dev-10",
        hubUserId: 42,
        ownerMemberId: "alice",
      },
    });

    writeCredFile({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 10,
      envSlug: "dev-10",
      ownerUserId: "7",
    });
    expect(loadHubCredentials()).toMatchObject({
      ok: true,
      hub: { hubUserId: 7 },
    });

    // Explicitly null values are treated as absent (legacy omission).
    writeCredFile({
      hubUrl: "https://hub.example.test",
      envCredential: FAKE_CREDENTIAL,
      envId: 10,
      envSlug: "dev-10",
      hubUserId: null,
      ownerMemberId: null,
    });
    const nullResult = loadHubCredentials();
    expect(nullResult.ok).toBe(true);
    if (nullResult.ok) {
      expect("hubUserId" in nullResult.hub).toBe(false);
      expect("ownerMemberId" in nullResult.hub).toBe(false);
    }

    // Conflicting hubUserId vs ownerUserId or invalid values set explicit null sentinel.
    for (const badOwner of [
      { hubUserId: 3, ownerUserId: 4 },
      { hubUserId: 0 },
      { hubUserId: "not-a-number" },
    ]) {
      writeCredFile({
        hubUrl: "https://hub.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 10,
        envSlug: "dev-10",
        ...badOwner,
      });
      const res = loadHubCredentials();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.hub.hubUserId).toBeNull();
      }
    }

    for (const badMember of ["", "   ", "../bad", 123]) {
      writeCredFile({
        hubUrl: "https://hub.example.test",
        envCredential: FAKE_CREDENTIAL,
        envId: 10,
        envSlug: "dev-10",
        ownerMemberId: badMember,
      });
      const res = loadHubCredentials();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.hub.ownerMemberId).toBeNull();
      }
    }
  });
});
