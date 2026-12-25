from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import check_links  # noqa: E402
import check_upstream_updates as checker  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OFFICIAL_REPO = "nexu-io/html-anything"
FORK_REPO = "SanHsien/html-anything"
UNGATED_WORKFLOWS = (
    "ci.yml",
    "fork-maintenance.yml",
    "upstream-check.yml",
    "codeql.yml",
    "dependency-freshness.yml",
)


def test_baseline_file_is_valid_and_complete() -> None:
    baseline = checker.load_baseline()

    assert baseline["repo"].endswith("html-anything.git")
    assert baseline["branch"] == "main"
    assert len(baseline["reviewed_through"]) == 40
    # Pinned as a shape, not as a literal. A hardcoded date turns every
    # legitimate upstream review into a test failure, and the pressure is then
    # to edit the test rather than to record the review.
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", baseline["reviewed_date"])


def test_workflow_is_scheduled_and_fails_when_the_check_breaks() -> None:
    workflow = (
        ROOT / ".github" / "workflows" / "upstream-check.yml"
    ).read_text(encoding="utf-8")

    assert "schedule:" in workflow
    assert "cron:" in workflow
    assert "workflow_dispatch:" in workflow
    assert "tools/check_upstream_updates.py" in workflow
    # Upstream main is a different product since 2026-11-11 (see DECISIONS.md),
    # so its new commits are reported but must not turn the check red.
    assert "--strict" not in workflow
    assert "fetch-depth: 0" in workflow
    assert "exit 1" in workflow


def test_render_markdown_reports_no_new_commits() -> None:
    baseline = {
        "repo": "https://example.invalid/upstream.git",
        "branch": "main",
        "reviewed_through": "a" * 40,
        "reviewed_date": "2026-08-28",
    }

    report = checker.render_markdown(baseline, [])

    assert "No new upstream commits" in report


def test_render_markdown_surfaces_check_failure() -> None:
    baseline = {
        "repo": "https://example.invalid/upstream.git",
        "branch": "main",
        "reviewed_through": "a" * 40,
        "reviewed_date": "2026-08-28",
    }

    report = checker.render_markdown(baseline, [], error="git fetch failed")

    assert "Check failed" in report
    assert "git fetch failed" in report


def test_load_baseline_rejects_missing_file(tmp_path: Path) -> None:
    with pytest.raises(checker.UpstreamCheckError):
        checker.load_baseline(tmp_path / "nope.json")


def test_baseline_matches_decisions_record() -> None:
    decisions = (ROOT / "docs" / "fork" / "DECISIONS.md").read_text(encoding="utf-8")
    upstream = (ROOT / "docs" / "fork" / "UPSTREAM.md").read_text(encoding="utf-8")
    baseline = json.loads(
        (ROOT / "tools" / "upstream_baseline.json").read_text(encoding="utf-8")
    )

    assert baseline["reviewed_date"] in decisions
    assert baseline["reviewed_through"][:7] in upstream
    # The 2026-08-30 triage filled these in, so the assertion flips: all four
    # axes carry a number. Zero stays legitimate -- it means the axis was
    # queried and was empty -- so presence and type are what get pinned.
    assert isinstance(baseline["reviewed_pr_through"], int)
    assert isinstance(baseline["reviewed_issue_through"], int)


def test_overlay_markdown_links_resolve() -> None:
    failures = 0
    for path in check_links.iter_documents():
        problems = check_links.check_document(path)
        failures += len(problems)
        for problem in problems:
            print(f"{path}: {problem}")
    assert failures == 0


def test_link_checker_does_not_treat_info_string_fence_as_closing(tmp_path: Path) -> None:
    # A line like ```py inside a fence is content, not a closing fence. If the
    # stripper closed on it, the pairing shifts and the prose link between the
    # two real blocks is swallowed as "code" and never checked.
    doc = tmp_path / "doc.md"
    doc.write_text(
        "```\na\n```py\nb\n```\n\n[prose](missing-prose-target.md)\n\n```\nc\n```\n",
        encoding="utf-8",
    )

    problems = check_links.check_document(doc)

    assert any("missing-prose-target.md" in p for p in problems)


@pytest.mark.parametrize(
    ("opener", "closer"),
    [("```", "````"), ("~~~", "~~~~~"), ("````", "````"), ("```", "```  ")],
)
def test_link_checker_accepts_longer_or_equal_closing_fence(
    tmp_path: Path, opener: str, closer: str
) -> None:
    # CommonMark: the closer repeats the opener's character at least as many
    # times, followed only by whitespace. Missing that leaves the block open,
    # swallowing the prose link below it until the next fence.
    doc = tmp_path / "doc.md"
    doc.write_text(
        f"{opener}\n[in-code](ignored-target.md)\n{closer}\n\n"
        "[prose](missing-prose-target.md)\n\n```\nc\n```\n",
        encoding="utf-8",
    )

    problems = check_links.check_document(doc)

    assert any("missing-prose-target.md" in p for p in problems)
    assert not any("ignored-target.md" in p for p in problems)


def test_link_checker_shorter_fence_does_not_close_block(tmp_path: Path) -> None:
    doc = tmp_path / "doc.md"
    doc.write_text(
        "````\n```\n[in-code](ignored-target.md)\n````\n\n[prose](missing-prose-target.md)\n",
        encoding="utf-8",
    )

    problems = check_links.check_document(doc)

    assert any("missing-prose-target.md" in p for p in problems)
    assert not any("ignored-target.md" in p for p in problems)


def _link_problems(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, text: str) -> list[str]:
    monkeypatch.setattr(check_links, "ROOT", tmp_path)
    doc = tmp_path / "doc.md"
    doc.write_text(text, encoding="utf-8")
    return check_links.check_document(doc)


# Each text renders [real](gone.md) as a real link in CommonMark (checked with
# markdown-it-py 4.2.0); a stray backtick or fence-like line must not hide it.
HIDDEN_LINK_CASES = {
    "code span crosses a blockquote paragraph break": (
        "> A stray ` backtick.\n>\n> [real](gone.md)\n>\n> Another ` backtick.\n"
    ),
    "escaped backtick opens a code span": (
        "An escaped \\` backtick, [real](gone.md), then `code`.\n"
    ),
    "code span crosses an ATX heading": "# A ` heading\n[real](gone.md) and ` here.\n",
    "indented backticks open a fence": "Para.\n\n    ```\n[real](gone.md)\n    ```\n",
    "fence outlives its list item": (
        "- Step:\n\n  ```sh\n  run\n\n[real](gone.md)\n\n  ```\n"
    ),
    "html block interrupts a paragraph": (
        "A stray ` tick.\n<pre>x</pre>\n[real](gone.md) and ` another.\n"
    ),
    "html comment interrupts a paragraph": (
        "A stray ` tick.\n<!-- note -->\n[real](gone.md) and ` another.\n"
    ),
    "list item opens with an ATX heading": (
        "- # A ` heading\n  [real](gone.md) and ` here.\n"
    ),
    "table cells split code spans": (
        "| a ` b | [real](gone.md) | c ` d |\n|---|---|---|\n"
    ),
    "five spaces after a list marker is indented code": (
        "-     ```\n  [real](gone.md)\n-     code ` x\n"
    ),
    "tab after a blockquote marker counts from line start": (
        ">\t```\n> ` x\n[real](gone.md)\n>\t` x\n"
    ),
}


@pytest.mark.parametrize("text", HIDDEN_LINK_CASES.values(), ids=HIDDEN_LINK_CASES.keys())
def test_code_detection_does_not_hide_a_real_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, text: str
) -> None:
    problems = _link_problems(tmp_path, monkeypatch, text)

    assert any("gone.md" in problem for problem in problems)


def test_unclosed_fence_fails_instead_of_hiding_the_rest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """CommonMark runs an unclosed fence to the end of the file, hiding every
    later link; the gate reports the fence rather than passing silently."""
    problems = _link_problems(tmp_path, monkeypatch, "Intro.\n\n```\n[real](gone.md)\n")

    assert any("第 3 行" in problem and "fence" in problem for problem in problems)


def test_code_in_blockquotes_and_spans_is_still_not_a_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    text = (
        "> ```\n> [x](fenced.md)\n>\n> ```\n\n"
        "Use `[y](span.md)` and ``a ` [z](z.md)``.\n"
    )

    assert _link_problems(tmp_path, monkeypatch, text) == []


def test_readme_keeps_upstream_english_product_contract() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")

    assert not (ROOT / "README.en.md").exists()
    assert "SanHsien 維護型 fork" in readme
    assert FORK_REPO in readme
    assert OFFICIAL_REPO in readme
    assert "FORK.md" in readme
    assert "REVIEW.md" in readme
    assert "pnpm -F @html-anything/next dev" in readme
    assert "Apache-2.0" in readme


def test_link_checker_skips_product_readme_and_scans_review() -> None:
    rels = {path.relative_to(ROOT).as_posix() for path in check_links.iter_documents()}

    assert "README.md" not in rels
    assert "README.zh-CN.md" not in rels
    assert "REVIEW.md" in rels
    assert "FORK.md" in rels
    assert "NOTICE.md" in rels
    assert "SECURITY.md" in rels
    assert "CONTRIBUTING.md" in rels
    assert "CONTRIBUTING.zh-CN.md" in rels
    assert "docs/fork/DECISIONS.md" in rels


def test_missing_relative_rejects_path_escape() -> None:
    problem = check_links._missing_relative(ROOT / "FORK.md", "../outside-the-repo")

    assert problem is not None
    assert "逃出 repo 根目錄" in problem
    assert check_links._missing_relative(ROOT / "FORK.md", "NOTICE.md") is None


def test_check_document_accepts_link_titles_and_ignores_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(check_links, "ROOT", tmp_path)
    (tmp_path / "real.md").write_text("x", encoding="utf-8")
    (tmp_path / "with space.md").write_text("x", encoding="utf-8")
    doc = tmp_path / "doc.md"
    lines = [
        "[titled](real.md \"A title\") [single](real.md 'T') [spaced](<with space.md>)",
        "```md",
        "[example](no-such-file.md)",
        "```",
        "inline `[ex](also-missing.md)` text",
        "[broken](missing.md)",
    ]
    doc.write_text("\n".join(lines) + "\n", encoding="utf-8")

    assert check_links.check_document(doc) == ["missing.md → 找不到 missing.md"]


def test_agents_overlay_points_at_fork_rules() -> None:
    agents = (ROOT / "AGENTS.md").read_text(encoding="utf-8")

    assert "SanHsien 維護型 fork overlay" in agents
    assert "FORK.md" in agents
    assert "不要推 `upstream`" in agents
    assert "Workspace Shape" in agents
    assert "pnpm -F @html-anything/next" in agents
    assert "REVIEW.md" in agents


def test_product_ci_is_not_official_repo_only() -> None:
    ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    assert "pnpm exec tsx scripts/guard.ts" in ci
    assert "pnpm -F @html-anything/e2e test" in ci
    assert "persist-credentials: false" in ci
    assert "actions/checkout@11d5960a326750d5838078e36cf38b85af677262" in ci
    assert "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020" in ci
    assert "uses: actions/checkout@v4" not in ci
    assert f"github.repository == '{OFFICIAL_REPO}'" not in ci


def test_every_workflow_is_classified() -> None:
    names = {path.name for path in (ROOT / ".github" / "workflows").glob("*.yml")}
    assert names == set(UNGATED_WORKFLOWS)


def test_ungated_workflows_are_not_official_repo_only() -> None:
    official_guard = f"github.repository == '{OFFICIAL_REPO}'"
    workflows = ROOT / ".github" / "workflows"
    for name in UNGATED_WORKFLOWS:
        text = (workflows / name).read_text(encoding="utf-8")
        assert official_guard not in text, name


def test_security_and_contributing_name_the_fork() -> None:
    security = (ROOT / "SECURITY.md").read_text(encoding="utf-8")
    contributing = (ROOT / "CONTRIBUTING.md").read_text(encoding="utf-8")

    assert FORK_REPO in security
    assert FORK_REPO in contributing
    assert "FORK.md" in security
    assert "FORK.md" in contributing
    assert "pnpm -F @html-anything/next dev" in contributing
    assert f"{OFFICIAL_REPO}/security/advisories/new" in security


def test_guard_contract_still_forbids_root_app_source() -> None:
    guard = (ROOT / "scripts" / "guard.ts").read_text(encoding="utf-8")
    assert 'forbidPath("app"' in guard
    assert 'forbidPath("src"' in guard
    assert 'forbidPath("tests/ui"' in guard
    assert not (ROOT / "src").exists()
    assert not (ROOT / "app").exists()
    assert not (ROOT / "tests" / "ui").exists()


def test_root_package_json_stays_scriptless() -> None:
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    assert package.get("scripts", {}) == {}
    assert list(package.get("devDependencies", {})) == ["tsx"]
    assert package["packageManager"].startswith("pnpm@")


def test_gitignore_covers_overlay_and_secrets() -> None:
    text = (ROOT / ".gitignore").read_text(encoding="utf-8")
    assert ".env*" in text
    assert ".venv/" in text
    assert "/next/.next/" in text
    assert "cookies.txt" in text
    assert "cookies.json" in text
    assert "credentials.json" in text


def test_agents_md_is_a_regular_file() -> None:
    agents = ROOT / "AGENTS.md"
    assert agents.is_file()
    assert not agents.is_symlink()


def test_fork_workflows_use_python_314() -> None:
    for name in ("fork-maintenance.yml", "upstream-check.yml"):
        text = (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")
        assert 'python-version: "3.14"' in text, name


def test_issue_templates_point_to_upstream_product() -> None:
    config = (ROOT / ".github" / "ISSUE_TEMPLATE" / "config.yml").read_text(
        encoding="utf-8"
    )
    assert OFFICIAL_REPO in config
    assert "blank_issues_enabled: false" in config
    assert f"{FORK_REPO}/blob/main/CONTRIBUTING.md" in config


def test_overlay_docs_use_the_counted_skill_total() -> None:
    fork = (ROOT / "FORK.md").read_text(encoding="utf-8")
    notice = (ROOT / "NOTICE.md").read_text(encoding="utf-8")
    rejections = (
        ROOT / "next" / "src" / "lib" / "skills" / "__tests__" / "install-rejections.test.ts"
    ).read_text(encoding="utf-8")

    assert "81 套 skill" in fork
    assert "81 skill templates" in notice
    assert "await fs.symlink" not in rejections


def test_no_tracked_git_symlinks() -> None:
    result = subprocess.run(
        ["git", "ls-files", "-s"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    for line in result.stdout.splitlines():
        mode = line.split(None, 1)[0]
        assert mode != "120000", line


def test_zh_cn_contributing_uses_workspace_paths() -> None:
    zh_cn = (ROOT / "CONTRIBUTING.zh-CN.md").read_text(encoding="utf-8")

    assert "next/src/lib/templates/skills/" in zh_cn
    assert "next/src/lib/agents/argv.ts" in zh_cn
    assert "export-menu.tsx" in zh_cn
    assert "drafts-menu.tsx" not in zh_cn
    assert "](src/" not in zh_cn
    assert "`src/lib/" not in zh_cn
    assert "pnpm -F @html-anything/next dev" in zh_cn
