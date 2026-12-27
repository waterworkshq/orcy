<!--
Thanks for contributing! Keep your existing description, closing keyword line (for example the word `Closes` followed by the issue number), project checks and machine-generated evidence (such as the bracketed test-evidence block or coverage comments) intact.

The test-impact section below is optional and advisory, not a merge gate. Delete it when there is no observable change, or write one line such as `No test impact: docs-only; validated by <command or CI job>`. If your PR already contains the bracketed test-evidence block or equivalent evidence, skip this section instead of repeating it.

GitHub's web UI fills this template into new pull requests automatically once this file is on `main`. In an interactive shell, `gh pr create --template .github/pull_request_template.md` can start from this file. Non-interactive PR creation with explicit `--body` or `--body-file` bypasses the template (and `--template` cannot be combined with them): paste the section below into the body while keeping your closing keyword line.

Guide: https://github.com/waterworkshq/orcy/blob/main/docs/TESTING.md#outcome-based-decision-table
Reviewer prompt: https://github.com/waterworkshq/orcy/blob/main/docs/TESTING.md#advisory-reviewer-prompt
-->

## Test impact (optional)

- **Regression:** what observable failure does this change fix or add, and which named test catches it (with its location)? Name existing preservation controls separately.
- **Reuse and run:** which existing owner suite or helper was reused (or why a new file), and which command or CI job ran the case?
- **Cost (only for new app boots, processes, native DBs, browsers or real waits):** what would a cheaper test miss? One line is enough; no essay or per-case tag is required. For reliability or performance changes, include matched base/head evidence on named trees, or write `unmeasured`.

<!--
Reviewer cues (advisory): if two suites drive the same inputs to the same outcome, ask which is redundant; keep witnesses that legitimately differ by driver, permission or lifecycle; challenge a test whose mock replaces the subject under test; treat unmeasured cost as unmeasured.

Filled example, feature change:
- **Regression:** a Mission with more than the Insights tag limit returns merged insights instead of an empty list; `reads a Mission past the tag bound in bounded sequential batches and keeps tail-label insights` in `packages/mcp/src/test/mission-context-tag-batching.test.ts` fails on base.
- **Reuse and run:** extended the existing MCP Mission-context suite; `corepack pnpm --filter @orcy/mcp test src/test/mission-context-tag-batching.test.ts` in `workspace-part (mcp daemon shared)`.
- **Cost:** no extra layer; an in-process mocked API client covers the batch split. Performance effect: `unmeasured`.

Filled example, no test impact:
No test impact: docs-only; validated by `corepack pnpm --filter @orcy/api test src/test/documentationValidation.test.ts` and the required PR checks.
-->
