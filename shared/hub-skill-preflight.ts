import { redactSecrets } from "./turn-classifier.js";

export const MAX_SKILL_REQUEST_BODY_BYTES = 1_572_864;
export const MAX_SKILL_BUNDLE_FILES = 50;
export const MAX_SKILL_SINGLE_FILE_BYTES = 256 * 1024;
export const MAX_SKILL_BUNDLE_TOTAL_BYTES = 1024 * 1024;
export const MAX_SKILL_PATH_DEPTH = 5;

const DEFAULT_JSON_OVERHEAD_BYTES = 4096;

const UTF8_ENCODER = new TextEncoder();
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const ALLOWED_REFERENCE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
]);

const ALLOWED_SCRIPT_EXTENSIONS = new Set([".sh", ".py", ".js", ".mjs", ".ts"]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "credentials.json",
  "secrets.json",
  "env-credential.json",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]);

const PLACEHOLDER_EMAIL_DOMAINS = new Set(["example.com", "example.org", "codevai.local"]);

const SECRET_CATEGORY_RULES: ReadonlyArray<{ category: string; pattern: RegExp }> = [
  { category: "hub_env_credential", pattern: /\bcdah_env_[A-Za-z0-9_-]{6,}\b/i },
  { category: "hub_enrollment_token", pattern: /\bcdah_enroll_[A-Za-z0-9_-]{6,}\b/i },
  { category: "hub_personal_access_token", pattern: /\bcdah_pat_[A-Za-z0-9_-]{6,}\b/i },
  {
    category: "pem_private_key",
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
  },
  {
    category: "provider_api_key",
    pattern:
      /\b(?:sk-(?:proj-|ant-[A-Za-z0-9_-]{1,32}-|live-|test-|run-)?[A-Za-z0-9_-]{12,256}|AIza[0-9A-Za-z_-]{20,80}|(?:AKIA|ASIA|AIDA)[0-9A-Z]{16,32}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,255}|github_pat_[A-Za-z0-9_]{20,255}|glpat-[A-Za-z0-9_-]{12,255}|glpat_[A-Za-z0-9_-]{12,255}|gitea_[A-Za-z0-9_-]{12,255}|xox[baprs]-[A-Za-z0-9-]{12,255}|npm_[A-Za-z0-9]{20,255})\b/,
  },
  {
    category: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,512}\b/,
  },
  {
    category: "bearer_header",
    pattern: /\bAuthorization\s*:\s*Bearer\s+(?!\[REDACTED\])[^\s"';\r\n]{8,512}/i,
  },
  {
    category: "bearer_token",
    pattern: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{16,512}={0,4}/i,
  },
  {
    category: "api_key_header",
    pattern:
      /\b(?:x-api-key|api-key|x-auth-token)\s*[:=]\s*["']?(?!\[REDACTED\])[^\s"',;}{]{8,512}/i,
  },
  {
    category: "credentialed_uri",
    pattern:
      /(?:postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|https?):\/\/(?!\[REDACTED\]@)[^\s/@?#]{1,256}:[^\s/@?#]{1,256}@/i,
  },
  {
    category: "secret_assignment",
    pattern:
      /\b(?:password|passwd|secret_key|client_secret|api_key|access_token|refresh_token|private_key|aws_secret_access_key)\s*[:=]\s*["']?(?!\[REDACTED\])[^\s"',;}{]{6,512}/i,
  },
];

const LOCAL_HOME_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`(=:])\/Users\/[A-Za-z0-9._-]+\//,
  /(?:^|[\s"'`(=:])\/home\/[A-Za-z0-9._-]+\//,
  /(?:^|[\s"'`(=:])[A-Za-z]:\\Users\\[^\\\s"'`]+\\/,
];

const INTERNAL_DOMAIN_REGEX =
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:local|internal|lan|corp|ts\.net)\b/gi;

const PRIVATE_IPV4_PATTERNS: readonly RegExp[] = [
  /\b10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/,
  /\b172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/,
  /\b192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/,
];

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;

const UNSAFE_SCRIPT_RULES: ReadonlyArray<{ category: string; pattern: RegExp }> = [
  {
    category: "pipe_remote_to_shell",
    pattern: /\b(?:curl|wget)\b[^|\r\n]{0,240}\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i,
  },
  { category: "reverse_shell_dev_tcp", pattern: /\/dev\/(?:tcp|udp)\//i },
  {
    category: "eval_base64_decode",
    pattern: /\beval\s+["'`]?\$\([^)]{0,160}base64\s+(?:-d|--decode)\b/i,
  },
  {
    category: "pipe_base64_to_shell",
    pattern: /\bbase64\s+(?:-d|--decode)\b[^|\r\n]{0,120}\|\s*(?:sh|bash|zsh)\b/i,
  },
  { category: "netcat_exec", pattern: /\b(?:nc|ncat|netcat)\b[^\r\n]{0,120}\s-(?:e|c)\s+/i },
  { category: "python_exec_b64decode", pattern: /\b(?:exec|eval)\s*\(\s*base64\.b64decode\b/i },
];

export type SkillPreflightErrorCode =
  | "BAD_REQUEST"
  | "INVALID_PATH"
  | "PAYLOAD_TOO_LARGE"
  | "DISALLOWED_FILE_TYPE"
  | "BINARY_FILE_FORBIDDEN"
  | "SECRET_DETECTED"
  | "PII_OR_INTERNAL_PATH_DETECTED"
  | "SCRIPTS_ACK_REQUIRED"
  | "UNSAFE_SCRIPT_PATTERN";

export interface SkillPreflightDiagnostic {
  file: string;
  path: string;
  code: SkillPreflightErrorCode;
  category: string;
  line?: number;
  message: string;
}

export interface SkillPreflightFileInput {
  path: string;
  content: string;
}

export type SkillPreflightFileKind = "skill_md" | "reference" | "script";

export interface NormalizedPreflightSkillFile {
  path: string;
  kind: SkillPreflightFileKind;
  content: string;
  sizeBytes: number;
}

export interface SkillPreflightMetadataText {
  label: string;
  text?: string | null;
}

export interface SkillPreflightInput {
  files: ReadonlyArray<SkillPreflightFileInput>;
  confirmScripts?: boolean;
  metadataTexts?: ReadonlyArray<SkillPreflightMetadataText>;
  payloadOverheadBytes?: number;
}

export interface SkillPreflightPassed {
  ok: true;
  files: NormalizedPreflightSkillFile[];
  scriptPaths: string[];
  hasScripts: boolean;
  totalBytes: number;
  estimatedJsonBytes: number;
}

export interface SkillPreflightRejected {
  ok: false;
  code: SkillPreflightErrorCode;
  error: string;
  diagnostics: SkillPreflightDiagnostic[];
  categories: string[];
  scriptPaths: string[];
}

export type SkillPreflightResult = SkillPreflightPassed | SkillPreflightRejected;

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i]!;
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function matchesAnyPattern(text: string, patterns: readonly RegExp[]): boolean {
  for (let i = 0; i < patterns.length; i += 1) {
    if (patterns[i]!.test(text)) {
      return true;
    }
  }
  return false;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function hasDisallowedBinaryMagicOrControl(bytes: Uint8Array): boolean {
  if (bytes.length >= 4) {
    // ELF
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
      return true;
    }
    const magicBE = readUint32BE(bytes, 0);
    // Mach-O 32/64 (both endianness) and Fat/Universal binary
    if (
      magicBE === 0xfeedface ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xcffaedfe ||
      magicBE === 0xcafebabe
    ) {
      return true;
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const headLen = bytes.length < 512 ? bytes.length : 512;
    const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, headLen));
    if (head.includes("This program cannot be run in DOS mode")) {
      return true;
    }
    const scanLen = bytes.length < 64 ? bytes.length : 64;
    for (let i = 2; i < scanLen; i += 1) {
      const b = bytes[i]!;
      if (b <= 0x08 || (b >= 0x0e && b <= 0x1f) || b === 0x7f) {
        return true;
      }
    }
  }
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (
      b === 0x00 ||
      b <= 0x08 ||
      b === 0x0b ||
      b === 0x0c ||
      (b >= 0x0e && b <= 0x1f) ||
      b === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

function normalizePosixSkillPath(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  const posixRaw = trimmed.replace(/\\/g, "/");
  if (posixRaw.startsWith("/")) {
    return null;
  }
  const rawSegments = posixRaw.split("/");
  const resolved: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!;
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return null;
    }
    if (seg.toLowerCase() === ".git") {
      return null;
    }
    resolved.push(seg);
  }
  if (resolved.length === 0) {
    return null;
  }
  return resolved.join("/");
}

function getPosixBaseName(cleanPath: string): string {
  const slashIdx = cleanPath.lastIndexOf("/");
  return slashIdx === -1 ? cleanPath : cleanPath.slice(slashIdx + 1);
}

function getPosixExtName(baseName: string): string {
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return "";
  }
  return baseName.slice(dotIdx).toLowerCase();
}

function isSensitiveFilename(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  if (
    lower === ".env" ||
    (lower.startsWith(".env.") &&
      lower !== ".env.example" &&
      lower !== ".env.sample" &&
      lower !== ".env.template")
  ) {
    return true;
  }
  if (SENSITIVE_EXACT_FILENAMES.has(lower)) {
    return true;
  }
  const ext = getPosixExtName(lower);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

function isForbiddenPrivateAssetPath(cleanPath: string): boolean {
  const lower = cleanPath.toLowerCase();
  return (
    lower === "memory.md" ||
    lower === "user.md" ||
    lower.startsWith("memory/") ||
    lower.startsWith("profiles/")
  );
}

function detectFileKindAndCheckWhitelist(
  cleanPath: string,
): { kind: SkillPreflightFileKind } | { reason: string } {
  const segments = cleanPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]!.startsWith(".")) {
      return { reason: "Hidden files or directories are forbidden." };
    }
  }
  if (isForbiddenPrivateAssetPath(cleanPath)) {
    return { reason: "Private memory and profile assets cannot be promoted." };
  }
  const baseName = getPosixBaseName(cleanPath);
  if (isSensitiveFilename(baseName)) {
    return { reason: "Sensitive filenames are forbidden." };
  }
  if (cleanPath === "SKILL.md") {
    return { kind: "skill_md" };
  }
  const ext = getPosixExtName(baseName);
  if (cleanPath.startsWith("references/") && segments.length >= 2) {
    if (!ALLOWED_REFERENCE_EXTENSIONS.has(ext)) {
      return { reason: "Extension not allowed under references/." };
    }
    return { kind: "reference" };
  }
  if (cleanPath.startsWith("scripts/") && segments.length >= 2) {
    if (!ALLOWED_SCRIPT_EXTENSIONS.has(ext)) {
      return { reason: "Extension not allowed under scripts/." };
    }
    return { kind: "script" };
  }
  return { reason: "Only SKILL.md, references/, and scripts/ paths are allowed." };
}

function scanTextForSecretCategories(text: string): string[] {
  const categories: string[] = [];
  if (redactSecrets(text) !== text) {
    categories.push("secret_redactor_match");
  }
  for (let i = 0; i < SECRET_CATEGORY_RULES.length; i += 1) {
    const rule = SECRET_CATEGORY_RULES[i]!;
    if (rule.pattern.test(text)) {
      categories.push(rule.category);
    }
  }
  return uniqueStrings(categories);
}

function hasInternalDomain(line: string): boolean {
  INTERNAL_DOMAIN_REGEX.lastIndex = 0;
  let match = INTERNAL_DOMAIN_REGEX.exec(line);
  while (match !== null) {
    if (match[0].toLowerCase() !== "codevai.local") {
      return true;
    }
    match = INTERNAL_DOMAIN_REGEX.exec(line);
  }
  return false;
}

function hasPersonalEmail(line: string): boolean {
  EMAIL_REGEX.lastIndex = 0;
  let match = EMAIL_REGEX.exec(line);
  while (match !== null) {
    const domain = (match[1] ?? "").toLowerCase();
    if (domain && !PLACEHOLDER_EMAIL_DOMAINS.has(domain)) {
      return true;
    }
    match = EMAIL_REGEX.exec(line);
  }
  return false;
}

function scanTextForPiiAndPaths(fileLabel: string, text: string): SkillPreflightDiagnostic[] {
  const diagnostics: SkillPreflightDiagnostic[] = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const lineNo = idx + 1;
    if (matchesAnyPattern(line, LOCAL_HOME_PATH_PATTERNS)) {
      diagnostics.push({
        file: fileLabel,
        path: fileLabel,
        code: "PII_OR_INTERNAL_PATH_DETECTED",
        category: "local_home_path",
        line: lineNo,
        message: "Local home directory path detected; remove before promoting.",
      });
    }
    if (hasInternalDomain(line)) {
      diagnostics.push({
        file: fileLabel,
        path: fileLabel,
        code: "PII_OR_INTERNAL_PATH_DETECTED",
        category: "internal_domain",
        line: lineNo,
        message: "Internal domain or tailnet host detected; remove before promoting.",
      });
    }
    if (matchesAnyPattern(line, PRIVATE_IPV4_PATTERNS)) {
      diagnostics.push({
        file: fileLabel,
        path: fileLabel,
        code: "PII_OR_INTERNAL_PATH_DETECTED",
        category: "private_ip",
        line: lineNo,
        message: "Private or tailnet IPv4 address detected; remove before promoting.",
      });
    }
    if (hasPersonalEmail(line)) {
      diagnostics.push({
        file: fileLabel,
        path: fileLabel,
        code: "PII_OR_INTERNAL_PATH_DETECTED",
        category: "personal_email",
        line: lineNo,
        message: "Non-placeholder email address detected; remove before promoting.",
      });
    }
  }
  return diagnostics;
}

function scanScriptForUnsafePatterns(fileLabel: string, text: string): SkillPreflightDiagnostic[] {
  const diagnostics: SkillPreflightDiagnostic[] = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const lineNo = idx + 1;
    for (let r = 0; r < UNSAFE_SCRIPT_RULES.length; r += 1) {
      const rule = UNSAFE_SCRIPT_RULES[r]!;
      if (rule.pattern.test(line)) {
        diagnostics.push({
          file: fileLabel,
          path: fileLabel,
          code: "UNSAFE_SCRIPT_PATTERN",
          category: rule.category,
          line: lineNo,
          message: "Potentially dangerous script pattern blocked by preflight gate.",
        });
      }
    }
  }
  return diagnostics;
}

function rejectPreflight(
  code: SkillPreflightErrorCode,
  error: string,
  diagnostics: SkillPreflightDiagnostic[],
  scriptPaths: string[] = [],
): SkillPreflightRejected {
  const cats: string[] = [];
  for (let i = 0; i < diagnostics.length; i += 1) {
    cats.push(diagnostics[i]!.category);
  }
  return {
    ok: false,
    code,
    error,
    diagnostics,
    categories: uniqueStrings(cats),
    scriptPaths,
  };
}

function comparePathsAsc(a: NormalizedPreflightSkillFile, b: NormalizedPreflightSkillFile): number {
  if (a.path < b.path) {
    return -1;
  }
  if (a.path > b.path) {
    return 1;
  }
  return 0;
}

export function preflightSkillBundle(input: SkillPreflightInput): SkillPreflightResult {
  if (!Array.isArray(input.files) || input.files.length === 0) {
    return rejectPreflight("BAD_REQUEST", "At least one file (SKILL.md) is required.", [
      {
        file: "files",
        path: "files",
        code: "BAD_REQUEST",
        category: "empty_bundle",
        message: "Skill bundle must contain between 1 and 50 files.",
      },
    ]);
  }
  if (input.files.length > MAX_SKILL_BUNDLE_FILES) {
    return rejectPreflight(
      "BAD_REQUEST",
      `Skill bundle exceeds maximum file count (${MAX_SKILL_BUNDLE_FILES}).`,
      [
        {
          file: "files",
          path: "files",
          code: "BAD_REQUEST",
          category: "too_many_files",
          message: `Maximum ${MAX_SKILL_BUNDLE_FILES} files allowed per promotion.`,
        },
      ],
    );
  }

  const seenLowerPaths = new Set<string>();
  const normalized: NormalizedPreflightSkillFile[] = [];
  let totalBytes = 0;

  for (let i = 0; i < input.files.length; i += 1) {
    const rawFile = input.files[i]!;
    if (typeof rawFile.content !== "string") {
      return rejectPreflight("BAD_REQUEST", "Skill file content must be a UTF-8 string.", [
        {
          file: "files",
          path: "files",
          code: "BAD_REQUEST",
          category: "invalid_content_type",
          message: "Every file entry must provide string content.",
        },
      ]);
    }

    const cleanPath = normalizePosixSkillPath(rawFile.path);
    if (!cleanPath) {
      return rejectPreflight("INVALID_PATH", "Skill bundle contains an invalid file path.", [
        {
          file: "files",
          path: "files",
          code: "INVALID_PATH",
          category: "invalid_path",
          message:
            "Path traversal, absolute paths, drive letters, and .git segments are forbidden.",
        },
      ]);
    }

    const depth = cleanPath.split("/").length;
    if (depth > MAX_SKILL_PATH_DEPTH) {
      return rejectPreflight(
        "INVALID_PATH",
        `File path depth exceeds limit (${MAX_SKILL_PATH_DEPTH}).`,
        [
          {
            file: cleanPath,
            path: cleanPath,
            code: "INVALID_PATH",
            category: "path_depth_exceeded",
            message: `Directory nesting depth must be <= ${MAX_SKILL_PATH_DEPTH}.`,
          },
        ],
      );
    }

    const lowerPath = cleanPath.toLowerCase();
    if (seenLowerPaths.has(lowerPath)) {
      return rejectPreflight("INVALID_PATH", "Duplicate file path detected in skill bundle.", [
        {
          file: cleanPath,
          path: cleanPath,
          code: "INVALID_PATH",
          category: "duplicate_path",
          message: "File paths must be unique (case-insensitive).",
        },
      ]);
    }
    seenLowerPaths.add(lowerPath);

    const kindResult = detectFileKindAndCheckWhitelist(cleanPath);
    if ("reason" in kindResult) {
      return rejectPreflight("DISALLOWED_FILE_TYPE", kindResult.reason, [
        {
          file: cleanPath,
          path: cleanPath,
          code: "DISALLOWED_FILE_TYPE",
          category: "disallowed_file_type",
          message: kindResult.reason,
        },
      ]);
    }

    if (rawFile.content.includes("\u0000") || hasLoneSurrogate(rawFile.content)) {
      return rejectPreflight("BINARY_FILE_FORBIDDEN", "Binary or invalid UTF-8 content rejected.", [
        {
          file: cleanPath,
          path: cleanPath,
          code: "BINARY_FILE_FORBIDDEN",
          category: "invalid_utf8_or_binary",
          message: "Only valid UTF-8 text files without NUL bytes are allowed.",
        },
      ]);
    }

    const bytes = UTF8_ENCODER.encode(rawFile.content);
    try {
      FATAL_UTF8_DECODER.decode(bytes);
    } catch {
      return rejectPreflight("BINARY_FILE_FORBIDDEN", "Invalid UTF-8 byte sequence rejected.", [
        {
          file: cleanPath,
          path: cleanPath,
          code: "BINARY_FILE_FORBIDDEN",
          category: "invalid_utf8",
          message: "File must be valid UTF-8 text.",
        },
      ]);
    }

    if (hasDisallowedBinaryMagicOrControl(bytes)) {
      return rejectPreflight("BINARY_FILE_FORBIDDEN", "Binary content rejected.", [
        {
          file: cleanPath,
          path: cleanPath,
          code: "BINARY_FILE_FORBIDDEN",
          category: "binary_payload",
          message: "Executable binaries and non-text control bytes are forbidden.",
        },
      ]);
    }

    if (bytes.byteLength > MAX_SKILL_SINGLE_FILE_BYTES) {
      return rejectPreflight(
        "PAYLOAD_TOO_LARGE",
        `Single file exceeds ${MAX_SKILL_SINGLE_FILE_BYTES} bytes limit.`,
        [
          {
            file: cleanPath,
            path: cleanPath,
            code: "PAYLOAD_TOO_LARGE",
            category: "single_file_too_large",
            message: `Single file must be <= ${MAX_SKILL_SINGLE_FILE_BYTES} bytes.`,
          },
        ],
      );
    }

    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_SKILL_BUNDLE_TOTAL_BYTES) {
      return rejectPreflight(
        "PAYLOAD_TOO_LARGE",
        `Skill bundle total size exceeds ${MAX_SKILL_BUNDLE_TOTAL_BYTES} bytes limit.`,
        [
          {
            file: cleanPath,
            path: cleanPath,
            code: "PAYLOAD_TOO_LARGE",
            category: "bundle_too_large",
            message: `Total bundle size must be <= ${MAX_SKILL_BUNDLE_TOTAL_BYTES} bytes.`,
          },
        ],
      );
    }

    normalized.push({
      path: cleanPath,
      kind: kindResult.kind,
      content: rawFile.content,
      sizeBytes: bytes.byteLength,
    });
  }

  let skillMdCount = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i]!.kind === "skill_md") {
      skillMdCount += 1;
    }
  }
  if (skillMdCount !== 1) {
    return rejectPreflight("BAD_REQUEST", "Skill bundle must contain exactly one root SKILL.md.", [
      {
        file: "SKILL.md",
        path: "SKILL.md",
        code: "BAD_REQUEST",
        category: "missing_skill_md",
        message: "Provide exactly one root SKILL.md file.",
      },
    ]);
  }

  const overheadBytes = input.payloadOverheadBytes ?? DEFAULT_JSON_OVERHEAD_BYTES;
  const serializedFiles: Array<{ path: string; content: string }> = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const file = normalized[i]!;
    serializedFiles.push({ path: file.path, content: file.content });
  }
  const estimatedJsonBytes =
    UTF8_ENCODER.encode(JSON.stringify(serializedFiles)).byteLength + overheadBytes;
  if (estimatedJsonBytes > MAX_SKILL_REQUEST_BODY_BYTES) {
    return rejectPreflight(
      "PAYLOAD_TOO_LARGE",
      `Estimated JSON request exceeds ${MAX_SKILL_REQUEST_BODY_BYTES} bytes limit.`,
      [
        {
          file: "files",
          path: "files",
          code: "PAYLOAD_TOO_LARGE",
          category: "request_body_too_large",
          message: `Serialized request body must be <= ${MAX_SKILL_REQUEST_BODY_BYTES} bytes.`,
        },
      ],
    );
  }

  const secretDiagnostics: SkillPreflightDiagnostic[] = [];
  const piiDiagnostics: SkillPreflightDiagnostic[] = [];

  const metaList = input.metadataTexts ?? [];
  for (let i = 0; i < metaList.length; i += 1) {
    const meta = metaList[i]!;
    if (!meta.text) {
      continue;
    }
    const secretCats = scanTextForSecretCategories(meta.text);
    for (let c = 0; c < secretCats.length; c += 1) {
      secretDiagnostics.push({
        file: meta.label,
        path: meta.label,
        code: "SECRET_DETECTED",
        category: secretCats[c]!,
        message:
          "Potential secret or credential detected in metadata field; remove before promoting.",
      });
    }
    const metaPii = scanTextForPiiAndPaths(meta.label, meta.text);
    for (let p = 0; p < metaPii.length; p += 1) {
      piiDiagnostics.push(metaPii[p]!);
    }
  }

  for (let i = 0; i < normalized.length; i += 1) {
    const file = normalized[i]!;
    const secretCats = scanTextForSecretCategories(file.content);
    for (let c = 0; c < secretCats.length; c += 1) {
      secretDiagnostics.push({
        file: file.path,
        path: file.path,
        code: "SECRET_DETECTED",
        category: secretCats[c]!,
        message: "Potential secret or credential detected; remove before promoting.",
      });
    }
    const filePii = scanTextForPiiAndPaths(file.path, file.content);
    for (let p = 0; p < filePii.length; p += 1) {
      piiDiagnostics.push(filePii[p]!);
    }
  }

  if (secretDiagnostics.length > 0) {
    return rejectPreflight(
      "SECRET_DETECTED",
      "Secret or credential material detected; promotion blocked.",
      secretDiagnostics,
    );
  }

  if (piiDiagnostics.length > 0) {
    return rejectPreflight(
      "PII_OR_INTERNAL_PATH_DETECTED",
      "Personal information, local path, internal domain, or private IP detected; promotion blocked.",
      piiDiagnostics,
    );
  }

  normalized.sort(comparePathsAsc);

  const scriptPaths: string[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i]!.kind === "script") {
      scriptPaths.push(normalized[i]!.path);
    }
  }

  if (scriptPaths.length > 0 && input.confirmScripts !== true) {
    const ackDiagnostics: SkillPreflightDiagnostic[] = [];
    for (let i = 0; i < scriptPaths.length; i += 1) {
      const sf = scriptPaths[i]!;
      ackDiagnostics.push({
        file: sf,
        path: sf,
        code: "SCRIPTS_ACK_REQUIRED",
        category: "scripts_ack_required",
        message: "Explicit acknowledgement is required for bundles containing scripts/.",
      });
    }
    return rejectPreflight(
      "SCRIPTS_ACK_REQUIRED",
      "Bundle contains scripts/ files; set confirmScripts=true to proceed.",
      ackDiagnostics,
      scriptPaths,
    );
  }

  const unsafeDiagnostics: SkillPreflightDiagnostic[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const file = normalized[i]!;
    if (file.kind === "script") {
      const found = scanScriptForUnsafePatterns(file.path, file.content);
      for (let f = 0; f < found.length; f += 1) {
        unsafeDiagnostics.push(found[f]!);
      }
    }
  }
  if (unsafeDiagnostics.length > 0) {
    return rejectPreflight(
      "UNSAFE_SCRIPT_PATTERN",
      "Potentially dangerous command pattern detected in scripts/; promotion blocked.",
      unsafeDiagnostics,
      scriptPaths,
    );
  }

  return {
    ok: true,
    files: normalized,
    scriptPaths,
    hasScripts: scriptPaths.length > 0,
    totalBytes,
    estimatedJsonBytes,
  };
}
