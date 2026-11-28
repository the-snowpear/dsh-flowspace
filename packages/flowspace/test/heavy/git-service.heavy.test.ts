import test from "node:test";
import { sanitizedGitEnv, HostGitService, parseUnifiedDiff } from "../../src/host/git.ts";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("HostGitService init, env scrubbing, untracked discard, staging/commit, diff, worktree, and expectedRevision", async () => {
  // Verify secret scrubbing never forwards API keys or DSH_* vars to git hooks
  const scrubbed = sanitizedGitEnv(true, {
    PATH: "/usr/bin",
    DEEPSEEK_API_KEY: "sk-secret",
    dsh_internal_flag: "1",
    GITHUB_TOKEN: "ghp_secret",
    HOME: "/home/dev",
  });
  assert.equal(scrubbed.DEEPSEEK_API_KEY, undefined);
  assert.equal(scrubbed.dsh_internal_flag, undefined);
  assert.equal(scrubbed.GITHUB_TOKEN, undefined);
  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.GIT_TERMINAL_PROMPT, "0");

  const dir = await mkdtemp(join(tmpdir(), "flowspace-git-test-"));
  const gitSvc = new HostGitService();
  try {
    // Initialize non-repo via `action: "init"`
    const beforeInit = await gitSvc.inspect(dir);
    assert.equal(beforeInit.isGitRepo, false);
    const inited = await gitSvc.act(dir, { action: "init", branch: "main" });
    assert.equal(inited.isGitRepo, true);

    await appendFile(join(dir, ".git", "config"), "\n[user]\n\tname = FlowSpace Test\n\temail = test@example.com\n");
    await writeFile(join(dir, "hello.txt"), "line 1\nline 2\n");
    await gitSvc.act(dir, { action: "stageAll" });
    const afterCommit = await gitSvc.act(dir, {
      action: "commit",
      message: "init commit",
    });
    assert.equal(afterCommit.isGitRepo, true);
    assert.equal(afterCommit.branch, "main");
    assert.equal(afterCommit.commits.length, 1);

    await writeFile(join(dir, "hello.txt"), "line 1\nline 2 modified\nline 3\n");
    await writeFile(join(dir, "untracked.txt"), "scratch");
    const status = await gitSvc.inspect(dir);
    assert.equal(status.unstaged.length, 2);

    // Discard handles untracked (`?`) files cleanly via `git clean -fd`
    const afterDiscardUntracked = await gitSvc.act(dir, {
      action: "discard",
      paths: ["untracked.txt"],
    });
    assert.equal(
      afterDiscardUntracked.unstaged.some((u) => u.path === "untracked.txt"),
      false,
    );

    const diff = await gitSvc.diff(dir, {
      target: "working",
      path: "hello.txt",
    });
    assert.ok(diff.hunks.length >= 1);
    assert.ok(
      parseUnifiedDiff(diff.text)[0]?.lines.some((l) =>
        l.includes("+line 2 modified"),
      ),
    );

    // Optimistic concurrency check rejects stale expectedRevision
    await assert.rejects(
      () =>
        gitSvc.act(dir, {
          action: "stageAll",
          expectedRevision: "stale-revision",
        }),
      /状态已变化/,
    );

    // Create isolated worktree
    const wtTarget = join(dir, "..", `wt-${Date.now()}`);
    try {
      const withWt = await gitSvc.act(dir, {
        action: "createWorktree",
        branch: "feat/isolated",
        worktreePath: wtTarget,
      });
      assert.ok(withWt.worktrees.some((w) => w.branch === "feat/isolated"));
      await gitSvc.act(dir, {
        action: "removeWorktree",
        worktreePath: wtTarget,
      });
    } finally {
      await rm(wtTarget, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
