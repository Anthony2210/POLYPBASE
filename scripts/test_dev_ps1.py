"""End-to-end tests: a bad commit headline must fail dev.ps1 check and the pre-push hook."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")
SH = shutil.which("sh") or shutil.which("bash")
ZERO_SHA = "0" * 40
BAD_HEADLINE = (
    "style: reformat the whole codebase with prettier and enforce it everywhere"
)
GOOD_HEADLINE = "feat: add a valid control headline"
DEPENDABOT_HEADLINE = (
    "build: bump the python-minor-patch group across 1 directory with 10 updates"
)
DEPENDABOT_ENV = {
    "GIT_AUTHOR_NAME": "dependabot[bot]",
    "GIT_AUTHOR_EMAIL": "49699333+dependabot[bot]@users.noreply.github.com",
}


def run(command, cwd, stdin=None, timeout=900, env_overrides=None):
    env = dict(os.environ)
    env.update(env_overrides or {})
    env.setdefault("GIT_AUTHOR_NAME", "Dev Check")
    env.setdefault("GIT_AUTHOR_EMAIL", "dev-check@example.test")
    env.setdefault("GIT_COMMITTER_NAME", "Dev Check")
    env.setdefault("GIT_COMMITTER_EMAIL", "dev-check@example.test")
    return subprocess.run(
        command,
        cwd=cwd,
        input=stdin,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def merge_base():
    """The base dev.ps1 compares with, so the tested commits are the only new ones."""
    for ref in ("refs/remotes/origin/main", "refs/heads/main"):
        result = run(["git", "merge-base", ref, "HEAD"], ROOT)
        if result.returncode == 0:
            return result.stdout.strip()
    raise AssertionError("neither origin/main nor main exists")


def make_commit(message, parent=None, env_overrides=None):
    """Commit the current tree (so dev.ps1 is this branch's) on top of the merge base."""
    tree = run(["git", "rev-parse", "HEAD^{tree}"], ROOT).stdout.strip()
    result = run(
        ["git", "commit-tree", tree, "-p", parent or merge_base(), "-m", message],
        ROOT,
        env_overrides=env_overrides,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


@unittest.skipUnless(POWERSHELL and SH, "needs PowerShell and a POSIX shell")
class DevCheckHookTests(unittest.TestCase):
    def setUp(self):
        path = Path(tempfile.mkdtemp(prefix="polypbase-dev-ps1-"))
        path.rmdir()  # git worktree add creates the directory itself
        self.worktree = path
        self.addCleanup(self._remove_worktree)

    def _remove_worktree(self):
        run(["git", "worktree", "remove", "--force", str(self.worktree)], ROOT)
        run(["git", "worktree", "prune"], ROOT)
        shutil.rmtree(self.worktree, ignore_errors=True)

    def _checkout(self, sha):
        result = run(
            ["git", "worktree", "add", "--detach", str(self.worktree), sha], ROOT
        )
        assert result.returncode == 0, result.stderr

    def _dev_ps1(self, *args):
        command = [POWERSHELL, "-NoProfile"]
        if os.name == "nt":
            # -ExecutionPolicy only exists on Windows; pwsh elsewhere allows scripts.
            command += ["-ExecutionPolicy", "Bypass"]
        command += ["-File", str(self.worktree / "scripts" / "dev.ps1"), *args]
        return run(command, cwd=self.worktree)

    def test_bad_headline_fails_check_and_hook(self):
        bad = make_commit(BAD_HEADLINE)
        self._checkout(bad)

        check = self._dev_ps1("check")
        output = check.stdout + check.stderr
        self.assertNotEqual(check.returncode, 0, output)
        self.assertIn("does not match the commit headline format", output)

        hook = run(
            [SH, str(self.worktree / ".githooks" / "pre-push")],
            cwd=self.worktree,
            stdin=f"refs/heads/dev {bad} refs/heads/dev {ZERO_SHA}\n",
        )
        hook_output = hook.stdout + hook.stderr
        self.assertNotEqual(hook.returncode, 0, hook_output)
        self.assertIn("does not match the commit headline format", hook_output)
        self.assertIn("git push --no-verify", hook_output)

    def test_good_headline_passes_fast_check(self):
        good = make_commit(GOOD_HEADLINE)
        self._checkout(good)
        result = self._dev_ps1("check", "-Fast")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_long_dependabot_headline_passes_fast_check(self):
        bot = make_commit(DEPENDABOT_HEADLINE, env_overrides=DEPENDABOT_ENV)
        self._checkout(make_commit(GOOD_HEADLINE, parent=bot))
        result = self._dev_ps1("check", "-Fast")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_long_human_headline_fails_fast_check(self):
        self._checkout(make_commit(DEPENDABOT_HEADLINE))
        result = self._dev_ps1("check", "-Fast")
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("does not match the commit headline format", output)


if __name__ == "__main__":
    unittest.main()
