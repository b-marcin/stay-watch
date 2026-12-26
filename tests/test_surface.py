import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def test_check_public_reads_docs_config(tmp_path):
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "config.json").write_text('{"name": "Example Hotel"}\n', encoding="utf-8")
    from stay_watch.guard import check_public

    findings = check_public(tmp_path, ["Example Hotel"])
    assert any(item.startswith("docs/config.json:") for item in findings)


def test_public_check_catches_split_lines_and_json_escapes_without_printing_terms(tmp_path):
    from stay_watch.guard import check_public

    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "page.html").write_bytes(b"Title\nVisit Example\n  Hotel today")
    (docs / "config.json").write_bytes(b'{\n  "name": "Ex\\u0061mple\\tHotel"\n}')
    findings = check_public(tmp_path, ["Example Hotel"])
    assert sorted(findings) == [
        "docs/config.json:2: hotel term found",
        "docs/page.html:2: hotel term found",
    ]


def test_an_unreadable_public_file_cannot_pass_the_public_check(tmp_path, monkeypatch):
    from stay_watch.guard import check_tree

    (tmp_path / "latest.json").write_text("{}")

    def unreadable(path):
        raise PermissionError("locked")

    monkeypatch.setattr(Path, "read_bytes", unreadable)
    findings = check_tree(tmp_path, ["Example Hotel"])
    assert findings and "latest.json" in findings[0]


def test_damaged_public_text_cannot_pass_as_a_binary_asset(tmp_path):
    from stay_watch.guard import check_tree

    (tmp_path / "page.html").write_bytes(b"Example Hotel\xff")
    (tmp_path / "config.json").write_bytes(b'{"name":"Example Hotel"}\0')
    (tmp_path / "icon.png").write_bytes(b"\x89PNG\0")
    findings = check_tree(tmp_path, ["Example Hotel"])
    assert sorted(line.split(":")[0] for line in findings) == ["config.json", "page.html"]
    assert all("Example Hotel" not in line for line in findings)


def test_a_directory_that_could_not_be_scanned_blocks_publication(tmp_path, monkeypatch):
    import os
    from stay_watch.guard import check_public, check_tree

    docs = tmp_path / "docs"
    locked = docs / "data"
    locked.mkdir(parents=True)
    scandir = os.scandir

    def unreadable(path):
        if Path(path) == locked:
            raise PermissionError("locked")
        return scandir(path)

    monkeypatch.setattr(os, "scandir", unreadable)
    assert check_tree(docs, ["Example Hotel"])
    assert check_public(tmp_path, ["Example Hotel"])


def test_the_web_manifest_is_checked_for_escaped_hotel_names(tmp_path):
    from stay_watch.guard import check_tree

    (tmp_path / "manifest.webmanifest").write_bytes(b'{"name":"Ex\\u0061mple Hotel"}')
    assert check_tree(tmp_path, ["Example Hotel"]) == ["manifest.webmanifest:1: hotel term found"]


def test_check_public_catches_an_inflected_name_nbsp_and_mixed_case(tmp_path):
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "inflected.txt").write_text("pokoje w Exampletownach\n", encoding="utf-8")
    (docs / "nbsp.txt").write_text("at Example\u00a0Hotel today\n", encoding="utf-8")
    (docs / "case.txt").write_text("eXaMpLeToWnAcH\n", encoding="utf-8")
    from stay_watch.guard import check_public

    findings = check_public(tmp_path, ["Examplet", "Example Hotel"])
    text = "\n".join(findings)
    assert "docs/inflected.txt:1:" in text
    assert "docs/nbsp.txt:1:" in text
    assert "docs/case.txt:1:" in text


def test_readme_says_to_enter_a_stem():
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    folded = readme.casefold()
    assert "stem" in folded
    assert "examplet" in folded


def test_unfinished_publication_blocks_the_public_check(tmp_path):
    from stay_watch.guard import check_public
    from stay_watch.publication import journal_path

    journal_path(tmp_path / "docs/data").mkdir()
    assert any("recovery required" in item for item in check_public(tmp_path, ["Example Hotel"]))


def test_dashboard_is_static_and_does_not_name_a_booking_engine():
    docs = REPO / "docs"
    html = (docs / "index.html").read_text(encoding="utf-8")
    scripts = list((docs / "js").glob("*.js"))
    for ref in re.findall(r'(?:src|href)="([^"]+)"', html):
        if ref.startswith("https://github.com/settings/"):
            continue
        target = (docs / ref).resolve()
        assert target.is_relative_to(docs) and target.is_file()
    assert '<script type="module" src="js/main.js"></script>' in html
    assert '<link rel="stylesheet" href="style.css">' in html
    for script in scripts:
        for dep in re.findall(r'\} from "([^"]+)";', script.read_text(encoding="utf-8")):
            assert dep.startswith("./") and (script.parent / dep).resolve() in scripts
    text = "\n".join(p.read_text(encoding="utf-8") for p in (docs / "index.html", docs / "style.css", *scripts))
    folded = text.casefold()
    assert "<title>Stay Watch</title>" in text
    assert "latest.json" in text
    assert "history.json" in text
    assert "config.json" in text
    assert '"data/"' in text
    assert "prefers-color-scheme" in text
    assert "example hotel" not in folded
    assert "examplehotel" not in folded
    # The booking host is shared by many hotels. A template may name it, but
    # the slug after /pl/ must be a placeholder, filled from localStorage.
    for url in re.findall(r"https?://[^\s\"'`<>]+", text, flags=re.IGNORECASE):
        low = url.casefold()
        if low.startswith("http://www.w3.org/2000/svg"):
            continue
        if low.startswith("https://api.github.com/") or low.startswith("https://github.com/settings/"):
            continue
        # Comment example of parsing a Pages address. Not a request, so only this string.
        if low == "https://owner.github.io/repo/":
            continue
        assert low.startswith("https://booking.profitroom.com/pl/"), url
        head = url.split("/pl/", 1)[1].split("/", 1)[0]
        assert not re.fullmatch(r"[A-Za-z0-9_-]+", head), url
    assert "profitroom" not in folded.replace("booking.profitroom.com", "")
    fetches = re.findall(r"""fetch\(\s*(["'])(.*?)\1""", text)
    for _quote, target in fetches:
        assert not target.casefold().startswith("http"), target
        assert not target.startswith("//"), target
    for api in (
        "XMLHttpRequest",
        "navigator.sendBeacon",
        "new WebSocket",
        "EventSource",
    ):
        assert api not in text


def test_failed_scan_still_reaches_the_public_check_and_the_commit():
    text = (REPO / ".github" / "workflows" / "scan.yml").read_text(encoding="utf-8")
    scan_at = text.index("name: Scan or search")
    check_at = text.index("name: Check public files")
    commit_at = text.index("name: Commit dashboard data")
    fail_at = text.index("name: Report a failed scan")
    assert scan_at < check_at < commit_at < fail_at
    scan_step = text[scan_at:check_at]
    assert "id: scan" in scan_step
    assert "continue-on-error: true" in scan_step
    assert "check-public" not in scan_step
    check_step = text[check_at:commit_at]
    assert "id: check" in check_step
    assert "if: steps.scan.outcome == 'success' || steps.scan.outcome == 'failure'" in check_step
    assert "check-public" in check_step
    commit_step = text[commit_at:fail_at]
    assert "steps.check.outcome == 'success'" in commit_step
    assert "inputs.mode != 'search'" in commit_step
    fail_step = text[fail_at:]
    assert "steps.scan.outcome == 'failure' || steps.due.outcome == 'failure'" in fail_step
    assert "exit 1" in fail_step


def test_push_rebases_and_retries_three_times():
    text = (REPO / ".github" / "workflows" / "scan.yml").read_text(encoding="utf-8")
    assert "fetch-depth: ${{ github.event_name == 'schedule' && '1' || '0' }}" in text
    assert text.index("git fetch --no-tags --unshallow") < text.index("name: Scan or search")
    assert "--checkpoint-before-mail" in text
    assert "queue: max" in text
    assert "bash .github/scripts/publish-data.sh" in text
    publish = (REPO / ".github/scripts/publish-data.sh").read_text(encoding="utf-8")
    assert "git fetch --no-tags origin" in publish and "git rebase FETCH_HEAD" in publish
    assert "for attempt in 1 2 3" in publish
    assert publish.index("check-public") < publish.index("git add") < publish.index("git push")


def test_config_push_queues_behind_the_same_scan_group():
    text = (REPO / ".github" / "workflows" / "scan.yml").read_text(encoding="utf-8")
    push = text.split("workflow_dispatch:")[0]
    assert "push:" in push
    assert "branches:" in push
    assert "- main" in push
    assert "- docs/config.json" in push
    assert "group: stay-watch" in text
    assert "cancel-in-progress: false" in text
    checkout = text.split("uses: actions/checkout@v4", 1)[1].split("uses: actions/setup-python@v5", 1)[0]
    assert "ref: ${{ github.ref_name }}" in checkout


def test_scan_workflow_is_scheduled_and_does_not_print_secrets():
    text = (REPO / ".github" / "workflows" / "scan.yml").read_text(encoding="utf-8")
    assert 'cron: "17 * * * *"' in text
    assert text.count("runs-on:") == 1
    assert text.count("actions/checkout@") == text.count("actions/setup-python@") == 1
    assert "timeout-minutes: 30" in text
    due = text.split("id: due", 1)[1].split("- name: Fetch history", 1)[0]
    assert "if: github.event_name == 'schedule'" in due
    assert "continue-on-error: true" in due
    assert "python -m stay_watch due" in due
    guard = "steps.due.outcome != 'success' || steps.due.outputs.scan != 'false'"
    assert f"if: github.event_name == 'schedule' && ({guard})" in text
    assert f"if: {guard}" in text.split("id: scan", 1)[1].split("env:", 1)[0]
    assert "workflow_dispatch" in text
    assert "contents: write" in text
    assert "check-public" in text
    assert "github-actions[bot]" in (REPO / ".github/scripts/publish-data.sh").read_text(encoding="utf-8")
    assert "cancel-in-progress: false" in text
    assert "echo" not in text.split("echo \"No changes in docs/data\"")[0]
    test = (REPO / ".github" / "workflows" / "test.yml").read_text(encoding="utf-8")
    assert "pytest" in test
    assert 'python-version: "3.12"' in test
