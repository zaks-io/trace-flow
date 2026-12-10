#!/usr/bin/env python3
"""Unit tests for scripts/agents/hook_guard.py."""

import unittest

from hook_guard import check_bash_command, check_file_path


class BashGuardTests(unittest.TestCase):
    def test_allows_dev_and_non_deploy_commands(self) -> None:
        allowed = [
            "bun run deploy:dev",
            "cd apps/proxy && bunx wrangler deploy",
            "cd apps/web && bun run build && cd ../proxy && bunx wrangler deploy",
            "cd apps/web && bun opennextjs-cloudflare deploy --env development",
            "bunx convex dev --once",
            "bun run ci:check",
            'git commit -m "docs: block convex deploy in hook"',
            'rg "convex deploy" .claude/ .codex/',
        ]
        for cmd in allowed:
            with self.subTest(cmd=cmd):
                self.assertIsNone(check_bash_command(cmd, cwd="/repo"))

    def test_blocks_production_deploys(self) -> None:
        blocked = [
            "convex deploy",
            "bunx convex deploy",
            "npx convex@latest deploy --yes",
            "cd packages/convex && bunx convex deploy",
            "bunx convex env set FOO bar --prod",
            "bunx wrangler secret put FOO --env production",
            "bun run --filter @trace-flow/web deploy:prod",
            "cd apps/proxy && bunx wrangler deploy --env production",
            "wrangler deploy -e production",
            "wrangler deploy --env=production",
            "wrangler deploy --config apps/web/wrangler.jsonc",
            "cd apps/web && bunx opennextjs-cloudflare deploy",
            "cd apps/web && bunx opennextjs-cloudflare deploy --env production",
            "cd apps/web && bunx wrangler deploy",
        ]
        for cmd in blocked:
            with self.subTest(cmd=cmd):
                reason = check_bash_command(cmd, cwd="/repo")
                self.assertIsNotNone(reason)
                assert reason is not None
                self.assertTrue(reason.startswith("Blocked:"))

    def test_blocks_unflagged_wrangler_deploy_from_web_cwd(self) -> None:
        reason = check_bash_command("bunx wrangler deploy", cwd="/repo/apps/web")
        self.assertIsNotNone(reason)


class FileGuardTests(unittest.TestCase):
    def test_allows_legitimate_repo_source_and_template_files(self) -> None:
        allowed = [
            "packages/convex/collectorCredentials.ts",
            "packages/convex/migrations/hardenSecrets.ts",
            "packages/convex/__tests__/collectorCredentials.test.ts",
            "docs/adr/0020-read-side-secret-boundaries.md",
            "docs/guides/analytics-credentials.md",
            "apps/proxy/src/__tests__/analytics-credentials.test.ts",
            "scripts/configure-mcp-runtime-secrets.sh",
            "apps/cli/.env.example",
            "apps/proxy-consumer/.dev.vars.example",
            "apps/web/.env.local.example",
        ]
        for path in allowed:
            with self.subTest(path=path):
                self.assertIsNone(check_file_path(path))

    def test_blocks_lockfiles_git_internals_and_secret_files(self) -> None:
        blocked = [
            "bun.lock",
            "/repo/package-lock.json",
            ".git/config",
            "/repo/.git/HEAD",
            ".env",
            ".env.local",
            "apps/web/.env.local",
            "apps/proxy-consumer/.dev.vars",
            ".tinyb",
            "/home/user/.ssh/id_ed25519",
            "/home/user/.aws/credentials",
            "/home/user/.config/gcloud/application_default_credentials.json",
            "certs/server.pem",
            "signing/apple.p12",
            "credentials.json",
        ]
        for path in blocked:
            with self.subTest(path=path):
                reason = check_file_path(path)
                self.assertIsNotNone(reason)
                assert reason is not None
                self.assertTrue(reason.startswith("Blocked:"))


if __name__ == "__main__":
    unittest.main()
