import { describe, expect, it } from "vitest";
import {
  detectLiveIssue,
  extractTodoProgress,
  isLongWaitOrPollingCommand,
} from "../shared/live-issue.js";
import {
  buildPermissionResponseForAction,
  buildTriagePermissionSummary,
  canApprovePermissionInPlace,
  isPersistentPermissionAction,
} from "../shared/permission-view.js";

describe("shared/live-issue", () => {
  const baseNow = Date.parse("2026-11-28T12:00:00.000Z");

  it("detects 3 consecutive parameter/contract failures on the same tool as looping", () => {
    const entries = [0, 1, 2].map((idx) => ({
      timestamp: new Date(baseNow - (30 - idx * 5) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `c_${idx}`,
        name: "edit",
        status: "failed",
        error: "old_string not found in src/app.ts",
        detail: { type: "edit", filePath: "/repo/src/app.ts" },
      },
    }));

    const issue = detectLiveIssue({ entries, nowMs: baseNow });
    expect(issue).not.toBeNull();
    expect(issue?.kind).toBe("looping");
    expect(issue?.toolName).toBe("edit");
    expect(issue?.repeatCount).toBe(3);
    expect(issue?.key).toContain("contract");
  });

  it("detects 4 identical repeated tool calls as looping", () => {
    const entries = [0, 1, 2, 3].map((idx) => ({
      timestamp: new Date(baseNow - (40 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `r_${idx}`,
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm run test:unit" },
      },
    }));

    const issue = detectLiveIssue({ entries, nowMs: baseNow });
    expect(issue).not.toBeNull();
    expect(issue?.kind).toBe("looping");
    expect(issue?.toolName).toBe("bash");
    expect(issue?.repeatCount).toBe(4);
    expect(issue?.key).toContain("repeat");
  });

  it("detects A-B-A-B-A-B ping-pong tool alternation as looping", () => {
    const entries = ["read", "edit", "read", "edit", "read", "edit"].map((name, idx) => ({
      timestamp: new Date(baseNow - (60 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `p_${idx}`,
        name,
        status: "completed",
        error: null,
        detail:
          name === "read"
            ? { type: "read", filePath: "/repo/a.ts" }
            : { type: "edit", filePath: "/repo/a.ts" },
      },
    }));

    const issue = detectLiveIssue({ entries, nowMs: baseNow });
    expect(issue).not.toBeNull();
    expect(issue?.kind).toBe("looping");
    expect(issue?.key).toContain("pingpong");
  });

  it("detects 10m stuck silence for normal running turns while exempting subagents and polling commands up to 45m", () => {
    const twelveMinAgo = baseNow - 12 * 60_000;
    const fiftyMinAgo = baseNow - 50 * 60_000;

    // Normal shell command silent for 12m -> stuck
    const normalStuck = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "s1",
            name: "bash",
            status: "running",
            error: null,
            detail: { type: "shell", command: "npm run build" },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: twelveMinAgo,
    });
    expect(normalStuck?.kind).toBe("stuck");
    expect(normalStuck?.silentMs).toBeGreaterThanOrEqual(12 * 60_000);

    // Waiting on active subagent for 12m -> exempt
    expect(
      detectLiveIssue({
        entries: [],
        nowMs: baseNow,
        lastActivityAtMs: twelveMinAgo,
        activeChildCount: 1,
      }),
    ).toBeNull();

    // Waiting on pending permission -> exempt
    expect(
      detectLiveIssue({
        entries: [],
        nowMs: baseNow,
        lastActivityAtMs: fiftyMinAgo,
        hasPendingPermission: true,
      }),
    ).toBeNull();

    // Known polling command silent for 12m -> exempt; silent for 50m -> stuck
    expect(isLongWaitOrPollingCommand("gh run watch 12345")).toBe(true);
    expect(isLongWaitOrPollingCommand("gt run watch 34")).toBe(true);
    expect(isLongWaitOrPollingCommand("gt -R o/r run watch 34")).toBe(true);
    expect(isLongWaitOrPollingCommand("gt pr checks 13 --required --watch")).toBe(true);
    expect(isLongWaitOrPollingCommand("gt workflow run ci.yml --follow")).toBe(true);
    expect(isLongWaitOrPollingCommand("tail -f /var/log/app.log")).toBe(true);
    expect(isLongWaitOrPollingCommand("npm test")).toBe(false);
    expect(isLongWaitOrPollingCommand("gt pr list")).toBe(false);
    expect(isLongWaitOrPollingCommand("gt pr checks 13")).toBe(false);

    const polling12m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "w1",
            name: "bash",
            status: "running",
            error: null,
            detail: { type: "shell", command: "gh run watch 999" },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: twelveMinAgo,
    });
    expect(polling12m).toBeNull();

    const polling50m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(fiftyMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "w2",
            name: "bash",
            status: "running",
            error: null,
            detail: { type: "shell", command: "gh run watch 999" },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: fiftyMinAgo,
    });
    expect(polling50m?.kind).toBe("stuck");
    expect(polling50m?.key).toContain("45m");

    // Completed async invoke_subagent dispatch waiting for wakeup -> exempt up to 45m
    const invokeSubagent12m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "sub1",
            name: "invoke_subagent",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: { TypeName: "impl-worker" } },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: twelveMinAgo,
      activeChildCount: 0,
    });
    expect(invokeSubagent12m).toBeNull();

    const invokeSubagent50m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(fiftyMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "sub2",
            name: "invoke_subagent",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: { TypeName: "impl-worker" } },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: fiftyMinAgo,
      activeChildCount: 0,
    });
    expect(invokeSubagent50m?.kind).toBe("stuck");
    expect(invokeSubagent50m?.key).toContain("45m");

    // Failed invoke_subagent or invoke_subagent followed by normal tool is NOT exempt
    const invokeSubagentFailed12m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "sub3",
            name: "invoke_subagent",
            status: "failed",
            error: "boom",
            detail: { type: "unknown", input: { TypeName: "impl-worker" } },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: twelveMinAgo,
      activeChildCount: 0,
    });
    expect(invokeSubagentFailed12m?.kind).toBe("stuck");
    expect(invokeSubagentFailed12m?.key).toBe("stuck:10m");

    const invokeThenRead12m = detectLiveIssue({
      entries: [
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "sub4",
            name: "invoke_subagent",
            status: "completed",
            error: null,
            detail: { type: "unknown" },
          },
        },
        {
          timestamp: new Date(twelveMinAgo).toISOString(),
          item: {
            type: "tool_call",
            callId: "r1",
            name: "read_file",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "a.ts" },
          },
        },
      ],
      nowMs: baseNow,
      lastActivityAtMs: twelveMinAgo,
      activeChildCount: 0,
    });
    expect(invokeThenRead12m?.kind).toBe("stuck");
    expect(invokeThenRead12m?.key).toBe("stuck:10m");
  });

  it("extracts latest todo progress from timeline entries", () => {
    const progress = extractTodoProgress([
      {
        item: {
          type: "todo",
          items: [
            { text: "Step 1", completed: true, status: "completed" },
            {
              text: "Step 2",
              completed: false,
              status: "in_progress",
              activeForm: "Running step 2",
            },
            { text: "Step 3", completed: false, status: "pending" },
          ],
        },
      },
    ]);
    expect(progress).toEqual({
      total: 3,
      completed: 1,
      inProgress: 1,
      activeText: "Running step 2",
    });
  });

  it("exempts schedule and CI polling commands from loop:pingpong detection", () => {
    const baseNow = Date.parse("2026-12-27T10:21:00.000Z");
    const mkEntry = (offsetSec: number, name: string, command?: string) => ({
      timestamp: new Date(baseNow - offsetSec * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `${name}_${offsetSec}`,
        name,
        status: "completed",
        error: null,
        detail: command ? { type: "shell", command } : { type: "unknown", input: { s: 30 } },
      },
    });

    // Legitimate CI polling: run_command + schedule alternating 6 calls
    expect(
      detectLiveIssue({
        entries: [
          mkEntry(180, "run_command", "gh pr checks 123"),
          mkEntry(150, "schedule"),
          mkEntry(120, "run_command", "gh pr checks 123"),
          mkEntry(90, "schedule"),
          mkEntry(60, "run_command", "gh pr checks 123"),
          mkEntry(30, "schedule"),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // Legitimate polling command + another tool is also exempt
    expect(
      detectLiveIssue({
        entries: [
          mkEntry(180, "run_command", "sleep 30"),
          mkEntry(150, "read_file"),
          mkEntry(120, "run_command", "sleep 30"),
          mkEntry(90, "read_file"),
          mkEntry(60, "run_command", "sleep 30"),
          mkEntry(30, "read_file"),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // Non-polling alternation (edit_file + run_command test failure) still triggers loop:pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkEntry(180, "edit_file"),
          mkEntry(150, "run_command", "npm test"),
          mkEntry(120, "edit_file"),
          mkEntry(90, "run_command", "npm test"),
          mkEntry(60, "edit_file"),
          mkEntry(30, "run_command", "npm test"),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", key: "loop:pingpong:edit_file+run_command" });

    // Polling exemption requires all 3 calls of that tool to be non-failed polling commands
    const mkFailedEntry = (offsetSec: number, name: string, command: string) => ({
      timestamp: new Date(baseNow - offsetSec * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `${name}_${offsetSec}_fail`,
        name,
        status: "failed",
        error: "exit 1",
        detail: { type: "shell", command },
      },
    });
    // One failed polling command -> still triggers loop:pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkEntry(180, "run_command", "gh pr checks 123"),
          mkEntry(150, "read_file"),
          mkFailedEntry(120, "run_command", "gh pr checks 123"),
          mkEntry(90, "read_file"),
          mkEntry(60, "run_command", "gh pr checks 123"),
          mkEntry(30, "read_file"),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", key: "loop:pingpong:read_file+run_command" });

    // Fewer than 3 polling commands (one missing command) -> still triggers loop:pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkEntry(180, "run_command", "gh pr checks 123"),
          mkEntry(150, "read_file"),
          mkEntry(120, "run_command"),
          mkEntry(90, "read_file"),
          mkEntry(60, "run_command", "gh pr checks 123"),
          mkEntry(30, "read_file"),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", key: "loop:pingpong:read_file+run_command" });
  });

  it("includes read pagination parameters in loop:repeat target key", () => {
    const mkReadByLineRange = (idx: number, startLine: number, endLine: number) => ({
      timestamp: new Date(baseNow - (40 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `rl_${idx}`,
        name: "read_file",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/large-service.ts",
          input: { Path: "/repo/large-service.ts", StartLine: startLine, EndLine: endLine },
        },
      },
    });

    // Sequential paginated reads of the same file (StartLine/EndLine) -> NOT looping
    expect(
      detectLiveIssue({
        entries: [
          mkReadByLineRange(0, 1, 200),
          mkReadByLineRange(1, 201, 400),
          mkReadByLineRange(2, 401, 600),
          mkReadByLineRange(3, 601, 800),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // Sequential paginated reads via offset/limit directly on detail -> NOT looping
    const mkReadByOffsetLimit = (idx: number, offset: number, limit: number) => ({
      timestamp: new Date(baseNow - (40 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `ro_${idx}`,
        name: "read",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/large-service.ts",
          offset,
          limit,
        },
      },
    });
    expect(
      detectLiveIssue({
        entries: [
          mkReadByOffsetLimit(0, 0, 100),
          mkReadByOffsetLimit(1, 100, 100),
          mkReadByOffsetLimit(2, 200, 100),
          mkReadByOffsetLimit(3, 300, 100),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // 4 identical paginated reads -> still triggers loop:repeat
    expect(
      detectLiveIssue({
        entries: [
          mkReadByLineRange(0, 1, 200),
          mkReadByLineRange(1, 1, 200),
          mkReadByLineRange(2, 1, 200),
          mkReadByLineRange(3, 1, 200),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", toolName: "read_file", repeatCount: 4 });

    expect(
      detectLiveIssue({
        entries: [
          mkReadByOffsetLimit(0, 100, 50),
          mkReadByOffsetLimit(1, 100, 50),
          mkReadByOffsetLimit(2, 100, 50),
          mkReadByOffsetLimit(3, 100, 50),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", toolName: "read", repeatCount: 4 });
  });

  it("avoids loop:pingpong on distinct file edits/reads paired with passing tests, but triggers on repeated targets or failing commands", () => {
    const mkFile = (idx: number, name: "read_file" | "edit_file", filePath: string) => ({
      timestamp: new Date(baseNow - (60 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `f_${idx}`,
        name,
        status: "completed",
        error: null,
        detail: { type: name === "read_file" ? "read" : "edit", filePath },
      },
    });
    const mkCmd = (idx: number, command: string, status: "completed" | "failed") => ({
      timestamp: new Date(baseNow - (60 - idx * 8) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `c_${idx}`,
        name: "run_command",
        status,
        error: status === "failed" ? "exit 1" : null,
        detail: { type: "shell", command },
      },
    });

    // Editing different files + running passing test suite -> NOT pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkFile(0, "edit_file", "/repo/a.ts"),
          mkCmd(1, "npm test", "completed"),
          mkFile(2, "edit_file", "/repo/b.ts"),
          mkCmd(3, "npm test", "completed"),
          mkFile(4, "edit_file", "/repo/c.ts"),
          mkCmd(5, "npm test", "completed"),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // Reading different files + running distinct passing test commands -> NOT pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkFile(0, "read_file", "/repo/a.ts"),
          mkCmd(1, "vitest run a.test.ts", "completed"),
          mkFile(2, "read_file", "/repo/b.ts"),
          mkCmd(3, "vitest run b.test.ts", "completed"),
          mkFile(4, "read_file", "/repo/c.ts"),
          mkCmd(5, "vitest run c.test.ts", "completed"),
        ],
        nowMs: baseNow,
      }),
    ).toBeNull();

    // Editing different files + consecutively failing commands -> still triggers loop:pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkFile(0, "edit_file", "/repo/a.ts"),
          mkCmd(1, "npm test", "failed"),
          mkFile(2, "edit_file", "/repo/b.ts"),
          mkCmd(3, "npm test", "failed"),
          mkFile(4, "edit_file", "/repo/c.ts"),
          mkCmd(5, "npm test", "failed"),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", key: "loop:pingpong:edit_file+run_command" });

    // Repeating same file + repeating same passing command -> still triggers loop:pingpong
    expect(
      detectLiveIssue({
        entries: [
          mkFile(0, "edit_file", "/repo/same.ts"),
          mkCmd(1, "npm test", "completed"),
          mkFile(2, "edit_file", "/repo/same.ts"),
          mkCmd(3, "npm test", "completed"),
          mkFile(4, "edit_file", "/repo/same.ts"),
          mkCmd(5, "npm test", "completed"),
        ],
        nowMs: baseNow,
      }),
    )?.toMatchObject({ kind: "looping", key: "loop:pingpong:edit_file+run_command" });
  });
});

describe("shared/permission-view", () => {
  it("classifies in-place approval eligibility for tool/mode vs plan/question", () => {
    expect(canApprovePermissionInPlace({ kind: "tool" })).toBe(true);
    expect(
      canApprovePermissionInPlace({
        kind: "mode",
        actions: [{ id: "allow", label: "Allow", behavior: "allow" }],
      }),
    ).toBe(true);
    expect(canApprovePermissionInPlace({ kind: "mode", actions: [] })).toBe(false);
    expect(canApprovePermissionInPlace({ kind: "plan" })).toBe(false);
    expect(canApprovePermissionInPlace({ kind: "question" })).toBe(false);
  });

  it("identifies persistent Always Allow actions and redacts command secrets in permission summaries", () => {
    expect(
      isPersistentPermissionAction({
        id: "allow_always",
        label: "Always Allow",
        behavior: "allow",
      }),
    ).toBe(true);
    expect(
      isPersistentPermissionAction({
        id: "allow_session",
        label: "本会话始终允许",
        behavior: "allow",
      }),
    ).toBe(true);
    expect(
      isPersistentPermissionAction({
        id: "allow_once",
        label: "Allow once",
        behavior: "allow",
      }),
    ).toBe(false);
    expect(
      isPersistentPermissionAction({
        id: "deny_always",
        label: "Always Deny",
        behavior: "deny",
      }),
    ).toBe(false);

    const summary = buildTriagePermissionSummary({
      id: "perm_1",
      kind: "tool",
      name: "bash",
      title: "Run shell command",
      detail: {
        type: "shell",
        command: "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def' https://api.local",
      },
      suggestions: [{ type: "addRules" }],
    });

    expect(summary.canApproveInPlace).toBe(true);
    expect(summary.command).toContain("Bearer [REDACTED]");
    expect(summary.command).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(summary.actions.some((a) => a.isPersistent)).toBe(true);

    const allowAlwaysAction = summary.actions.find((a) => a.isPersistent)!;
    const response = buildPermissionResponseForAction(
      {
        id: "perm_1",
        kind: "tool",
        name: "bash",
        suggestions: [{ type: "addRules" }],
      },
      allowAlwaysAction,
    );
    expect(response).toEqual({
      behavior: "allow",
      selectedActionId: allowAlwaysAction.id,
      updatedPermissions: [{ type: "addRules" }],
    });
  });
});
