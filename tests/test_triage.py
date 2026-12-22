"""Tests for triage.py - stdlib unittest only, no network, no key.

Run:  python3 -m unittest discover -s tests -v

The live backend is tested with recorded response shapes and a
stubbed transport (unittest.mock over urlopen / _call). No test
touches the network or a real API key.
"""
import contextlib
import io
import json
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import triage  # noqa: E402


def issue(labels, **overrides):
    base = {"number": 1, "title": "Something broke", "labels": labels,
            "author": "tester", "url": ""}
    base.update(overrides)
    return base


class TriageRuleTests(unittest.TestCase):
    def test_auth_label_is_p1_auth_team(self):
        result = triage.triage_issue(issue(["auth"]))
        self.assertEqual(result["priority"], "P1")
        self.assertEqual(result["owner"], "auth-team")

    def test_security_label_is_p1(self):
        result = triage.triage_issue(issue(["security"]))
        self.assertEqual(result["priority"], "P1")

    def test_auth_beats_bug_because_rules_are_ordered(self):
        result = triage.triage_issue(issue(["bug", "auth"]))
        self.assertEqual(result["owner"], "auth-team")

    def test_cli_label_is_p2_cli_team(self):
        result = triage.triage_issue(issue(["cli", "ux"]))
        self.assertEqual((result["priority"], result["owner"]),
                         ("P2", "cli-team"))

    def test_docs_label_is_p3_docs_team(self):
        result = triage.triage_issue(issue(["documentation"]))
        self.assertEqual((result["priority"], result["owner"]),
                         ("P3", "docs-team"))

    def test_unmatched_labels_fall_through_to_default(self):
        result = triage.triage_issue(issue(["question"]))
        self.assertEqual(result["priority"], triage.DEFAULT_TRIAGE[0])
        self.assertEqual(result["owner"], triage.DEFAULT_TRIAGE[1])

    def test_github_dict_labels_are_normalized(self):
        raw = {"number": 7, "title": "Login fails",
               "labels": [{"name": "Auth"}, {"name": "Bug"}],
               "user": {"login": "octocat"},
               "html_url": "https://example.invalid/issues/7"}
        normalized = triage.normalize_issue(raw)
        self.assertEqual(normalized["labels"], ["auth", "bug"])
        self.assertEqual(normalized["author"], "octocat")
        self.assertEqual(triage.triage_issue(normalized)["priority"], "P1")

    def test_pull_requests_are_flagged_for_filtering(self):
        raw = {"number": 9, "title": "A PR, not an issue", "labels": [],
               "pull_request": {"url": "https://example.invalid/pr/9"}}
        self.assertTrue(triage.normalize_issue(raw)["is_pull_request"])


class GateTests(unittest.TestCase):
    def run_demo(self, decide):
        backend = triage.SimulatedBackend()
        result, log = triage.run_flow(backend, decide=decide)
        return backend, result, log

    def test_gate_deny_blocks_send_but_keeps_draft(self):
        backend, result, log = self.run_demo(decide=lambda: False)
        self.assertFalse(result["sent"])
        self.assertEqual(backend.sent, [])          # send never executed
        self.assertEqual(len(backend.drafts), 1)    # draft still created
        self.assertTrue(any("DENIED" in line for line in log))

    def test_gate_approve_executes_send_exactly_once(self):
        backend, result, log = self.run_demo(decide=lambda: True)
        self.assertTrue(result["sent"])
        self.assertEqual(len(backend.sent), 1)
        self.assertTrue(any("APPROVED" in line for line in log))

    def test_no_decision_defaults_to_deny(self):
        backend, result, _ = self.run_demo(decide=None)
        self.assertFalse(result["sent"])
        self.assertEqual(backend.sent, [])

    def test_approve_and_deny_flags_conflict(self):
        with self.assertRaises(ValueError):
            triage.make_gate_decision(approve=True, deny=True)

    def test_interactive_gate_needs_an_explicit_yes(self):
        self.assertFalse(triage.make_gate_decision(
            interactive=True, input_fn=lambda prompt: "sure"))
        self.assertTrue(triage.make_gate_decision(
            interactive=True, input_fn=lambda prompt: "yes"))

    def test_interactive_gate_eof_is_a_deny_not_a_traceback(self):
        def closed_stdin(prompt):
            raise EOFError

        self.assertFalse(triage.make_gate_decision(
            interactive=True, input_fn=closed_stdin))


class LabellingTests(unittest.TestCase):
    def test_every_demo_log_line_is_labelled_simulated(self):
        backend = triage.SimulatedBackend()
        _, log = triage.run_flow(backend, decide=lambda: False)
        self.assertTrue(log)
        for line in log:
            self.assertTrue(line.startswith("[SIMULATED]"), line)

    def test_summary_names_repo_and_gate(self):
        triaged = [triage.triage_issue(issue(["cli"]))]
        text = triage.format_summary("ComposioHQ", "composio", triaged)
        self.assertIn("ComposioHQ/composio", text)
        self.assertIn("approval", text)

    def test_live_backend_without_key_fails_honestly(self):
        with self.assertRaises(triage.LiveError):
            triage.LiveBackend("")


class OutputPresentationTests(unittest.TestCase):
    """The demo log is the on-camera surface: clean lines, no dumps."""

    def test_no_raw_json_or_email_body_in_demo_log(self):
        for decide in (lambda: False, lambda: True):
            backend = triage.SimulatedBackend()
            _, log = triage.run_flow(backend, decide=decide)
            for line in log:
                self.assertNotIn("{", line, line)
                self.assertNotIn("Labels:", line, line)  # body stays in the draft

    def test_demo_log_lines_stay_short_enough_to_read(self):
        backend = triage.SimulatedBackend()
        _, log = triage.run_flow(backend, decide=lambda: False)
        for line in log:
            self.assertLessEqual(len(line), 140, line)

    def test_triage_rows_align_owner_column(self):
        backend = triage.SimulatedBackend()
        _, log = triage.run_flow(backend, decide=lambda: False)
        rows = [line.split("] ", 1)[1] for line in log if "  #1" in line]
        self.assertEqual(len(rows), 4)
        # Owner is the third token in every row, padded to one width
        # in the raw line so the titles line up in a column.
        owners = [row.split()[2] for row in rows]
        self.assertEqual(owners, ["cli-team", "auth-team", "docs-team",
                                  "maintainers"])


class LabelEdgeCaseTests(unittest.TestCase):
    def test_no_labels_at_all(self):
        self.assertEqual(triage.normalize_labels(None), set())
        self.assertEqual(triage.normalize_labels([]), set())
        result = triage.triage_issue(issue([]))
        self.assertEqual(result["owner"], triage.DEFAULT_TRIAGE[1])

    def test_duplicate_labels_collapse_case_insensitively(self):
        self.assertEqual(triage.normalize_labels(["Bug", "bug", " BUG "]),
                         {"bug"})

    def test_dict_label_without_a_name_is_skipped_not_guessed(self):
        self.assertEqual(
            triage.normalize_labels([{"color": "red"}, {"name": "cli"}]),
            {"cli"})

    def test_non_string_label_entries_are_skipped(self):
        self.assertEqual(triage.normalize_labels([42, None, "docs"]),
                         {"docs"})

    def test_a_single_string_label_is_accepted(self):
        self.assertEqual(triage.normalize_labels("Auth"), {"auth"})

    def test_security_beats_cli_because_p1_rule_is_first(self):
        result = triage.triage_issue(issue(["cli", "security"]))
        self.assertEqual((result["priority"], result["owner"]),
                         ("P1", "auth-team"))

    def test_enhancement_is_p3_maintainers(self):
        result = triage.triage_issue(issue(["enhancement"]))
        self.assertEqual((result["priority"], result["owner"]),
                         ("P3", "maintainers"))

    def test_missing_title_and_user_still_normalize(self):
        normalized = triage.normalize_issue({"number": 3, "labels": []})
        self.assertEqual(normalized["title"], "(untitled)")
        self.assertEqual(normalized["author"], "unknown")

    def test_non_dict_issue_item_raises(self):
        with self.assertRaises(ValueError):
            triage.normalize_issue("not an issue")


class SummaryTests(unittest.TestCase):
    def test_empty_summary_says_zero_honestly(self):
        text = triage.format_summary("ComposioHQ", "composio", [])
        self.assertIn("0 open issue(s) triaged.", text)
        self.assertIn("No open issues to triage", text)


class EmptyAndPullRequestFlowTests(unittest.TestCase):
    """Flow-level behaviour on quiet repos, via the simulated backend."""

    def backend_returning(self, issues_payload):
        backend = triage.SimulatedBackend()
        original = backend.execute

        def execute(tool_slug, arguments=None):
            if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
                return {"successful": True, "data": {"issues": issues_payload}}
            return original(tool_slug, arguments)

        backend.execute = execute
        return backend

    def test_empty_issue_list_still_creates_a_draft(self):
        backend = self.backend_returning([])
        result, log = triage.run_flow(backend, decide=lambda: False)
        self.assertEqual(result["triaged"], [])
        self.assertEqual(len(backend.drafts), 1)   # decided + documented
        self.assertFalse(result["sent"])
        self.assertTrue(any("0 issue(s)" in line for line in log))

    def test_all_pull_request_page_triages_zero_issues(self):
        prs = [{"number": 1, "title": "PR one", "labels": ["bug"],
                "pull_request": {"url": "https://example.invalid/pr/1"}},
               {"number": 2, "title": "PR two", "labels": ["auth"],
                "pull_request": {"url": "https://example.invalid/pr/2"}}]
        backend = self.backend_returning(prs)
        result, _ = triage.run_flow(backend, decide=lambda: False)
        self.assertEqual(result["triaged"], [])

    def test_failed_issue_listing_raises_instead_of_triaging_nothing(self):
        backend = triage.SimulatedBackend()
        backend.execute = lambda slug, arguments=None: {
            "successful": False, "error": "boom"}
        with self.assertRaises(RuntimeError):
            triage.run_flow(backend, decide=lambda: False)

    def test_limit_below_one_is_rejected(self):
        with self.assertRaises(ValueError):
            triage.run_flow(triage.SimulatedBackend(), limit=0,
                            decide=lambda: False)


class SlugPickingTests(unittest.TestCase):
    SLUGS = ["GITHUB_ISSUES_LIST_ASSIGNED_TO_ME",
             "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY",
             "GITHUB_ISSUES_LIST_FOR_REPO"]

    def test_exact_slug_beats_plausible_keyword_matches(self):
        picked = triage._pick_slug(
            self.SLUGS, exact=("GITHUB_ISSUES_LIST_FOR_REPO",),
            keywords=("ISSUES_LIST_FOR_REPO",),
            exclude=("ASSIGNED", "MENTIONED", "CREATED_BY"))
        self.assertEqual(picked, "GITHUB_ISSUES_LIST_FOR_REPO")

    def test_keyword_fallback_never_picks_an_excluded_tool(self):
        picked = triage._pick_slug(
            ["GITHUB_ISSUES_LIST_ASSIGNED_TO_ME"],
            keywords=("ISSUES_LIST",), exclude=("ASSIGNED",))
        self.assertIsNone(picked)

    def test_no_match_returns_none_so_the_caller_raises(self):
        self.assertIsNone(triage._pick_slug(["SOMETHING_ELSE"],
                                            keywords=("SEND_EMAIL",)))


def live_backend():
    backend = triage.LiveBackend("test-key-not-a-real-key")
    backend.accounts = {"github": "acct-gh", "gmail": "acct-gm"}
    backend.user_id = "triage-user"
    backend._sleep = lambda seconds: None   # retries must not slow tests
    return backend


def tools_payload(*slugs):
    return (200, {"items": [{"slug": s} for s in slugs]})


class SlugDiscoveryTests(unittest.TestCase):
    def test_find_slug_prefers_exact_over_first_listed(self):
        backend = live_backend()
        backend._call = lambda method, path, body=None: tools_payload(
            "GITHUB_ISSUES_LIST_ASSIGNED_TO_ME", "GITHUB_ISSUES_LIST_FOR_REPO")
        slug = backend._find_slug(
            "github", "ISSUES_LIST_FOR_REPO",
            exact=("GITHUB_ISSUES_LIST_FOR_REPO",),
            exclude=("ASSIGNED",), search="list issues")
        self.assertEqual(slug, "GITHUB_ISSUES_LIST_FOR_REPO")

    def test_find_slug_search_hit_without_a_match_raises(self):
        # Regression test for the 2026-12-21 live bug: the first
        # search hit must never be returned just for existing.
        backend = live_backend()
        calls = iter([tools_payload(),
                      tools_payload("GITHUB_ISSUES_LIST_ASSIGNED_TO_ME")])
        backend._call = lambda method, path, body=None: next(calls)
        with self.assertRaises(triage.LiveError):
            backend._find_slug(
                "github", "ISSUES_LIST_FOR_REPO",
                exact=("GITHUB_ISSUES_LIST_FOR_REPO",),
                exclude=("ASSIGNED",), search="list issues")


class ExtractIssuesTests(unittest.TestCase):
    def test_live_details_envelope(self):
        payload = {"data": {"details": [{"number": 1}]}}
        self.assertEqual(triage._extract_issues(payload), [{"number": 1}])

    def test_plain_list_and_response_data_envelopes(self):
        self.assertEqual(triage._extract_issues({"data": [{"number": 2}]}),
                         [{"number": 2}])
        payload = {"data": {"response_data": {"issues": [{"number": 3}]}}}
        self.assertEqual(triage._extract_issues(payload), [{"number": 3}])

    def test_present_but_empty_list_is_a_real_zero(self):
        self.assertEqual(triage._extract_issues({"data": {"details": []}}), [])

    def test_unknown_envelope_raises_instead_of_reporting_zero(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_issues({"data": {"something_new": {"x": 1}}})

    def test_missing_data_raises(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_issues({"successful": True})


class DraftIdTests(unittest.TestCase):
    def test_verified_response_data_shape(self):
        payload = {"data": {"response_data": {"id": "draft-123"}}}
        self.assertEqual(triage._extract_draft_id(payload, "GMAIL_X"),
                         "draft-123")

    def test_older_top_level_id_shape(self):
        self.assertEqual(
            triage._extract_draft_id({"data": {"id": "d1"}}, "GMAIL_X"), "d1")

    def test_no_draft_id_is_a_failure_not_a_draft_named_none(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_draft_id({"data": {"response_data": {}}},
                                     "GMAIL_X")


class HttpBehaviourTests(unittest.TestCase):
    def http_error(self, code, body):
        return urllib.error.HTTPError(
            "https://backend.composio.dev", code, "err", {},
            io.BytesIO(body if isinstance(body, bytes)
                       else json.dumps(body).encode()))

    def call_with_urlopen(self, effect):
        backend = live_backend()
        patch_kwargs = ({"side_effect": effect}
                        if isinstance(effect, BaseException)
                        else {"return_value": effect})
        with mock.patch.object(triage.urllib.request, "urlopen",
                               **patch_kwargs):
            return backend._call("GET", "/api/v3/tools")

    def test_404_tool_lookup_surfaces_status_and_body(self):
        err = self.http_error(404, {"message": "tool not found"})
        with self.assertRaises(triage.LiveError) as ctx:
            self.call_with_urlopen(err)
        self.assertEqual(ctx.exception.status, 404)
        self.assertIn("tool not found", str(ctx.exception))

    def test_401_points_at_the_api_key(self):
        err = self.http_error(401, {"message": "unauthorized"})
        with self.assertRaises(triage.LiveError) as ctx:
            self.call_with_urlopen(err)
        self.assertEqual(ctx.exception.status, 401)
        self.assertIn("COMPOSIO_API_KEY", str(ctx.exception))

    def test_429_is_named_as_rate_limiting(self):
        err = self.http_error(429, {"message": "slow down"})
        with self.assertRaises(triage.LiveError) as ctx:
            self.call_with_urlopen(err)
        self.assertIn("rate limited", str(ctx.exception))

    def test_non_json_error_body_is_kept_as_an_excerpt(self):
        err = self.http_error(502, b"Bad Gateway from a proxy")
        with self.assertRaises(triage.LiveError) as ctx:
            self.call_with_urlopen(err)
        self.assertIn("Bad Gateway", str(ctx.exception))

    def test_non_json_success_body_raises_live_error(self):
        class FakeResponse:
            status = 200

            def read(self):
                return b"<html>not json</html>"

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with self.assertRaises(triage.LiveError):
            self.call_with_urlopen(FakeResponse())

    def test_timeout_becomes_a_live_error_not_a_traceback(self):
        with self.assertRaises(triage.LiveError):
            self.call_with_urlopen(
                urllib.error.URLError(TimeoutError("timed out")))


class ExecuteSlugTests(unittest.TestCase):
    def test_tool_level_failure_flag_raises_despite_http_200(self):
        backend = live_backend()
        backend._call = lambda method, path, body=None: (
            200, {"successful": False, "error": {"message": "tool broke"}})
        with self.assertRaises(triage.LiveError):
            backend._execute_slug("GMAIL_SEND_EMAIL", "gmail", {})

    def test_fallback_arguments_retry_only_on_validation_errors(self):
        backend = live_backend()
        seen = []

        def flaky(method, path, body=None):
            seen.append(body["arguments"])
            if len(seen) == 1:
                raise triage.LiveError("bad arguments", status=422)
            return 200, {"successful": True, "data": {}}

        backend._call = flaky
        backend._execute_slug("GMAIL_CREATE_EMAIL_DRAFT", "gmail",
                              {"recipient_email": "a@b.c"},
                              fallback_arguments={"to": "a@b.c"})
        self.assertEqual(seen[1], {"to": "a@b.c"})

    def test_fallback_is_not_retried_on_auth_failure(self):
        backend = live_backend()
        calls = []

        def unauthorized(method, path, body=None):
            calls.append(1)
            raise triage.LiveError("unauthorized", status=401)

        backend._call = unauthorized
        with self.assertRaises(triage.LiveError):
            backend._execute_slug("GMAIL_CREATE_EMAIL_DRAFT", "gmail",
                                  {"recipient_email": "a@b.c"},
                                  fallback_arguments={"to": "a@b.c"})
        self.assertEqual(len(calls), 1)   # no duplicate attempt

    def test_missing_connected_account_raises(self):
        backend = live_backend()
        backend.accounts = {}
        with self.assertRaises(triage.LiveError):
            backend._execute_slug("GMAIL_SEND_EMAIL", "gmail", {})


class IssuePaginationTests(unittest.TestCase):
    def backend_with_pages(self, pages):
        backend = live_backend()
        seen_pages = []

        def execute_slug(slug, toolkit, arguments, fallback_arguments=None):
            page = arguments.get("page", 1)
            seen_pages.append(page)
            return {"data": {"details": pages[page - 1]}}

        backend._execute_slug = execute_slug
        backend.seen_pages = seen_pages
        return backend

    def test_all_pr_first_page_does_not_starve_the_limit(self):
        pr = {"number": 1, "pull_request": {"url": "x"}}
        issue = {"number": 2, "title": "Real issue"}
        backend = self.backend_with_pages([[pr] * 10, [issue]])
        collected = backend._fetch_issue_pages(
            "GITHUB_ISSUES_LIST_FOR_REPO", "o", "r", want=1, per_page=10)
        self.assertEqual(backend.seen_pages, [1, 2])
        self.assertIn(issue, collected)

    def test_pagination_stops_on_a_short_page(self):
        backend = self.backend_with_pages([[{"number": 1}]])
        collected = backend._fetch_issue_pages(
            "GITHUB_ISSUES_LIST_FOR_REPO", "o", "r", want=5, per_page=10)
        self.assertEqual(backend.seen_pages, [1])
        self.assertEqual(len(collected), 1)

    def test_pagination_is_capped(self):
        full_page = [{"number": n, "pull_request": {"url": "x"}}
                     for n in range(10)]
        backend = self.backend_with_pages([full_page] * 5)
        backend._fetch_issue_pages(
            "GITHUB_ISSUES_LIST_FOR_REPO", "o", "r", want=5, per_page=10)
        self.assertEqual(len(backend.seen_pages),
                         triage.LiveBackend.MAX_ISSUE_PAGES)


class FakeResponse:
    """Minimal urlopen context-manager double."""

    def __init__(self, payload, status=200):
        self.status = status
        self._body = json.dumps(payload).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def http_error(code, body, headers=None):
    return urllib.error.HTTPError(
        "https://backend.composio.dev", code, "err", headers or {},
        io.BytesIO(body if isinstance(body, bytes)
                   else json.dumps(body).encode()))


class RetryBehaviourTests(unittest.TestCase):
    """Bounded retry: 429 for any method, transient 5xx for GET only."""

    def backend_with_urlopen(self, effects):
        backend = live_backend()
        sleeps = []
        backend._sleep = sleeps.append
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(req)
            effect = effects[min(len(calls) - 1, len(effects) - 1)]
            if isinstance(effect, BaseException):
                raise effect
            return effect

        return backend, fake_urlopen, calls, sleeps

    def test_429_is_retried_and_eventually_succeeds(self):
        backend, fake, calls, sleeps = self.backend_with_urlopen([
            http_error(429, {"message": "slow down"}),
            http_error(429, {"message": "slow down"}),
            FakeResponse({"items": []})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            status, _ = backend._call("GET", "/api/v3/tools")
        self.assertEqual(status, 200)
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [1.0, 2.0])   # exponential backoff

    def test_429_exhaustion_reports_attempts_and_rate_limit(self):
        backend, fake, calls, _ = self.backend_with_urlopen(
            [http_error(429, {"message": "slow down"})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            with self.assertRaises(triage.LiveError) as ctx:
                backend._call("POST", "/api/v3/tools/execute/X", {})
        self.assertEqual(ctx.exception.status, 429)
        self.assertEqual(len(calls), 1 + triage.LiveBackend.MAX_CALL_RETRIES)
        self.assertIn("rate limited", str(ctx.exception))
        self.assertIn("after 3 attempts", str(ctx.exception))

    def test_retry_after_header_is_honoured_and_capped(self):
        err = http_error(429, {"message": "slow down"},
                         headers={"Retry-After": "60"})
        backend, fake, calls, sleeps = self.backend_with_urlopen(
            [err, FakeResponse({"items": []})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            backend._call("GET", "/api/v3/tools")
        self.assertEqual(sleeps, [triage.LiveBackend.RETRY_MAX_SECONDS])

    def test_transient_5xx_is_retried_for_get(self):
        backend, fake, calls, _ = self.backend_with_urlopen([
            http_error(503, {"message": "unavailable"}),
            FakeResponse({"items": []})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            status, _ = backend._call("GET", "/api/v3/tools")
        self.assertEqual((status, len(calls)), (200, 2))

    def test_transient_5xx_is_not_retried_for_post(self):
        # A POST may have reached the tool before the 5xx; retrying
        # a create/send could duplicate it. Fail loudly instead.
        backend, fake, calls, _ = self.backend_with_urlopen(
            [http_error(503, {"message": "unavailable"})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            with self.assertRaises(triage.LiveError):
                backend._call("POST", "/api/v3/tools/execute/X", {})
        self.assertEqual(len(calls), 1)

    def test_401_is_never_retried(self):
        backend, fake, calls, _ = self.backend_with_urlopen(
            [http_error(401, {"message": "unauthorized"})])
        with mock.patch.object(triage.urllib.request, "urlopen", fake):
            with self.assertRaises(triage.LiveError):
                backend._call("GET", "/api/v3/tools")
        self.assertEqual(len(calls), 1)


class PaginationRobustnessTests(unittest.TestCase):
    """A tool that ignores the page argument must not fake progress."""

    def backend(self, execute_slug):
        backend = live_backend()
        backend._execute_slug = execute_slug
        return backend

    def test_overlapping_pages_are_deduplicated(self):
        pages = {1: [{"number": 1}, {"number": 2}],
                 2: [{"number": 2}, {"number": 3}],
                 3: [{"number": 3}]}
        backend = self.backend(
            lambda slug, tk, args, fallback_arguments=None:
            {"data": {"details": pages[args.get("page", 1)]}})
        collected = backend._fetch_issue_pages(
            "S", "o", "r", want=3, per_page=2)
        self.assertEqual([i["number"] for i in collected], [1, 2, 3])

    def test_ignored_page_argument_falls_back_to_page_number(self):
        calls = []

        def execute_slug(slug, tk, args, fallback_arguments=None):
            calls.append(dict(args))
            if "page_number" in args:
                return {"data": {"details": [{"number": 3},
                                             {"number": 4}]}}
            # This tool ignores `page` and always returns page 1.
            return {"data": {"details": [{"number": 1}, {"number": 2}]}}

        backend = self.backend(execute_slug)
        collected = backend._fetch_issue_pages(
            "S", "o", "r", want=4, per_page=2)
        self.assertEqual([i["number"] for i in collected], [1, 2, 3, 4])
        self.assertTrue(any("page_number" in c for c in calls))

    def test_repeated_page_stops_instead_of_looping_duplicates(self):
        calls = []

        def execute_slug(slug, tk, args, fallback_arguments=None):
            calls.append(1)
            return {"data": {"details": [{"number": 1}, {"number": 2}]}}

        backend = self.backend(execute_slug)
        collected = backend._fetch_issue_pages(
            "S", "o", "r", want=5, per_page=2)
        self.assertEqual([i["number"] for i in collected], [1, 2])
        # page 1, page 2 (ignored), one page_number retry, then stop
        self.assertEqual(len(calls), 3)


class SlugListingCacheTests(unittest.TestCase):
    def test_search_then_find_fetches_each_toolkit_listing_once(self):
        backend = live_backend()
        calls = []

        def fake_call(method, path, body=None):
            calls.append(path)
            if "toolkit_slug=github" in path:
                return tools_payload("GITHUB_ISSUES_LIST_FOR_REPO")
            return tools_payload("GMAIL_CREATE_EMAIL_DRAFT")

        backend._call = fake_call
        backend.search_tools("list GitHub issues")
        slug = backend._find_slug(
            "github", "ISSUES_LIST_FOR_REPO",
            exact=("GITHUB_ISSUES_LIST_FOR_REPO",))
        self.assertEqual(slug, "GITHUB_ISSUES_LIST_FOR_REPO")
        github_listings = [p for p in calls
                           if "toolkit_slug=github" in p and "search" not in p]
        self.assertEqual(len(github_listings), 1)

    def test_empty_listing_is_not_cached(self):
        backend = live_backend()
        responses = iter([tools_payload(),
                          tools_payload("GMAIL_SEND_EMAIL")])
        backend._call = lambda method, path, body=None: next(responses)
        self.assertEqual(backend._list_tool_slugs("gmail"), [])
        self.assertEqual(backend._list_tool_slugs("gmail"),
                         ["GMAIL_SEND_EMAIL"])


class EntryPointTests(unittest.TestCase):
    def test_conflicting_gate_flags_fail_before_any_backend_work(self):
        with mock.patch.object(triage, "SimulatedBackend") as backend_cls:
            self.assertEqual(triage.main(["--approve", "--deny"]), 2)
        backend_cls.assert_not_called()

    def test_owner_repo_as_one_string_is_rejected(self):
        with self.assertRaises(ValueError):
            triage.run_flow(triage.SimulatedBackend(),
                            owner="ComposioHQ/composio", repo="x",
                            decide=lambda: False)

    def test_main_default_deny_notice_is_labelled_and_comes_last(self):
        # Regression: the gate's default-deny notice used to print
        # the moment the gate ran, which put it ABOVE the flow log
        # (the log prints only when the flow returns) and without
        # the [SIMULATED] label every other demo line carries.
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO("")):
            with contextlib.redirect_stdout(out):
                rc = triage.main([])
        self.assertEqual(rc, 0)
        lines = out.getvalue().splitlines()
        self.assertTrue(lines)
        for line in lines:
            self.assertTrue(line.startswith("[SIMULATED]"), line)
        notice = [i for i, line in enumerate(lines)
                  if "defaulting to DENY" in line]
        gate = [i for i, line in enumerate(lines)
                if "Gate decision: DENIED" in line]
        self.assertEqual(len(notice), 1)
        self.assertTrue(gate)
        self.assertGreater(notice[0], gate[0])


class EnvFileTests(unittest.TestCase):
    def test_export_prefix_quotes_and_existing_env_wins(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".env"
            path.write_text(
                "# a comment\n"
                "export TRIAGE_TEST_A='quoted value'\n"
                'TRIAGE_TEST_B = "double quoted"\n'
                "TRIAGE_TEST_C=plain\n")
            with mock.patch.dict(os.environ, {}, clear=True):
                triage.load_env_file(path)
                self.assertEqual(os.environ["TRIAGE_TEST_A"], "quoted value")
                self.assertEqual(os.environ["TRIAGE_TEST_B"], "double quoted")
                self.assertEqual(os.environ["TRIAGE_TEST_C"], "plain")
                # A second load must not override values already set.
                path.write_text("TRIAGE_TEST_C=changed\n")
                triage.load_env_file(path)
                self.assertEqual(os.environ["TRIAGE_TEST_C"], "plain")


class MalformedIssueTests(unittest.TestCase):
    """Partial or malformed issue items fail loud, never plausible."""

    def test_missing_number_raises(self):
        with self.assertRaises(ValueError):
            triage.normalize_issue({"title": "No number", "labels": []})

    def test_string_number_raises(self):
        with self.assertRaises(ValueError):
            triage.normalize_issue({"number": "42", "labels": []})

    def test_boolean_number_raises(self):
        with self.assertRaises(ValueError):
            triage.normalize_issue({"number": True, "labels": []})

    def test_single_dict_label_is_accepted(self):
        self.assertEqual(triage.normalize_labels({"name": "Bug"}), {"bug"})

    def test_extract_issues_rejects_scalar_data(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_issues({"data": "a string, not a list"})
        with self.assertRaises(triage.LiveError):
            triage._extract_issues({"data": None})


class DraftIdShapeTests(unittest.TestCase):
    def test_draft_id_under_response_data_draft_id(self):
        payload = {"data": {"response_data": {"draft_id": "d-9"}}}
        self.assertEqual(triage._extract_draft_id(payload, "GMAIL_X"), "d-9")

    def test_empty_string_id_is_not_an_id(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_draft_id({"data": {"id": ""}}, "GMAIL_X")

    def test_non_dict_payload_raises(self):
        with self.assertRaises(triage.LiveError):
            triage._extract_draft_id(["not", "a", "dict"], "GMAIL_X")


def backend_with_accounts(accounts):
    """LiveBackend whose connected_accounts call returns `accounts`."""
    backend = triage.LiveBackend("test-key-not-a-real-key")
    backend._sleep = lambda seconds: None

    def fake_call(method, path, body=None):
        if path.startswith("/api/v3/connected_accounts"):
            return 200, {"items": accounts}
        if "tool_router/session" in path:
            return 201, {"session_id": "sess_test"}
        raise AssertionError(f"unexpected call {method} {path}")

    backend._call = fake_call
    return backend


class PartialConnectionTests(unittest.TestCase):
    """One toolkit connected, the other not: the missing one is
    named, the connected one still authorizes."""

    def account(self, slug, status="ACTIVE", flat=False):
        if flat:
            return {"toolkit_slug": slug, "status": status,
                    "id": f"acct-{slug}", "user_id": "triage-user"}
        return {"toolkit": {"slug": slug}, "status": status,
                "id": f"acct-{slug}", "user_id": "triage-user"}

    def test_github_connected_gmail_missing(self):
        backend = backend_with_accounts([self.account("github")])
        backend.create_session("triage-user", triage.TOOLKITS)
        self.assertEqual(backend.authorize("github")["status"], "CONNECTED")
        with self.assertRaises(triage.LiveError) as ctx:
            backend.authorize("gmail")
        self.assertIn("gmail", str(ctx.exception))
        self.assertIn("not connected", str(ctx.exception))

    def test_gmail_connected_github_missing(self):
        backend = backend_with_accounts([self.account("gmail")])
        backend.create_session("triage-user", triage.TOOLKITS)
        self.assertEqual(backend.authorize("gmail")["status"], "CONNECTED")
        with self.assertRaises(triage.LiveError) as ctx:
            backend.authorize("github")
        self.assertIn("github", str(ctx.exception))

    def test_non_active_account_does_not_count_as_connected(self):
        backend = backend_with_accounts(
            [self.account("github", status="INITIATED"),
             self.account("gmail")])
        backend.create_session("triage-user", triage.TOOLKITS)
        with self.assertRaises(triage.LiveError):
            backend.authorize("github")
        self.assertEqual(backend.authorize("gmail")["status"], "CONNECTED")

    def test_first_active_account_wins_the_user_id(self):
        # Deterministic adoption: with two connected accounts
        # carrying different user_ids, the session takes the
        # first one in the response, never last-one-wins.
        gh = self.account("github")
        gh["user_id"] = "user-github"
        gm = self.account("gmail")
        gm["user_id"] = "user-gmail"
        backend = backend_with_accounts([gh, gm])
        backend.create_session("fallback-user", triage.TOOLKITS)
        self.assertEqual(backend.user_id, "user-github")

    def test_flat_toolkit_slug_shape_is_accepted(self):
        backend = backend_with_accounts(
            [self.account("github", flat=True),
             self.account("gmail", flat=True)])
        backend.create_session("triage-user", triage.TOOLKITS)
        self.assertEqual(backend.authorize("github")["status"], "CONNECTED")
        self.assertEqual(backend.authorize("gmail")["status"], "CONNECTED")


class LiveEmptyAndPrPagesTests(unittest.TestCase):
    def backend_with_pages(self, pages):
        backend = live_backend()
        seen = []

        def execute_slug(slug, toolkit, arguments, fallback_arguments=None):
            page = arguments.get("page", 1)
            seen.append(page)
            return {"data": {"details": pages[page - 1]}}

        backend._execute_slug = execute_slug
        backend.seen_pages = seen
        return backend

    def test_empty_first_page_is_a_real_zero_with_one_call(self):
        backend = self.backend_with_pages([[]])
        collected = backend._fetch_issue_pages(
            "GITHUB_ISSUES_LIST_FOR_REPO", "o", "r", want=5, per_page=10)
        self.assertEqual(collected, [])
        self.assertEqual(backend.seen_pages, [1])

    def test_all_pr_pages_return_only_prs_up_to_the_cap(self):
        page = [{"number": n, "pull_request": {"url": "x"}}
                for n in range(10)]
        backend = self.backend_with_pages([page, page, page])
        collected = backend._fetch_issue_pages(
            "GITHUB_ISSUES_LIST_FOR_REPO", "o", "r", want=5, per_page=10)
        self.assertEqual(len(backend.seen_pages),
                         triage.LiveBackend.MAX_ISSUE_PAGES)
        self.assertTrue(collected)
        self.assertTrue(all("pull_request" in item for item in collected))


class RerunBehaviourTests(unittest.TestCase):
    """A second run is a fresh, independent run: the gate is asked
    again, a new draft is created, and nothing sends without that
    run's own approval. No run can spend another run's approval."""

    def test_two_denied_runs_triage_the_same_and_send_nothing(self):
        results = []
        for _ in range(2):
            backend = triage.SimulatedBackend()
            result, _ = triage.run_flow(backend, decide=lambda: False)
            results.append((backend, result))
        first, second = results
        self.assertEqual([i["number"] for i in first[1]["triaged"]],
                         [i["number"] for i in second[1]["triaged"]])
        for backend, _ in results:
            self.assertEqual(len(backend.drafts), 1)
            self.assertEqual(backend.sent, [])

    def test_deny_then_approve_on_one_backend_sends_exactly_once(self):
        backend = triage.SimulatedBackend()
        triage.run_flow(backend, decide=lambda: False)
        result, _ = triage.run_flow(backend, decide=lambda: True)
        self.assertTrue(result["sent"])
        self.assertEqual(len(backend.drafts), 2)   # one draft per run
        self.assertEqual(len(backend.sent), 1)     # only the approved run


class FlowShapeTests(unittest.TestCase):
    """A backend answering success with an unreadable shape must
    fail the run, not decay into a plausible empty result."""

    def backend_with_execute(self, execute):
        backend = triage.SimulatedBackend()
        backend.execute = execute
        return backend

    def test_issue_data_that_is_not_a_dict_raises(self):
        def execute(tool_slug, arguments=None):
            if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
                return {"successful": True, "data": None}
            return {"successful": True, "data": {}}

        with self.assertRaises(RuntimeError):
            triage.run_flow(self.backend_with_execute(execute),
                            decide=lambda: False)

    def test_issue_data_without_an_issues_list_raises(self):
        def execute(tool_slug, arguments=None):
            if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
                return {"successful": True, "data": {"unexpected": 1}}
            return {"successful": True, "data": {}}

        with self.assertRaises(RuntimeError):
            triage.run_flow(self.backend_with_execute(execute),
                            decide=lambda: False)

    def test_draft_data_without_a_draft_id_raises(self):
        original = triage.SimulatedBackend().execute

        def execute(tool_slug, arguments=None):
            if tool_slug.startswith("GMAIL_CREATE"):
                return {"successful": True, "data": {"status": "ok?"}}
            return original(tool_slug, arguments)

        with self.assertRaises(RuntimeError):
            triage.run_flow(self.backend_with_execute(execute),
                            decide=lambda: False)


if __name__ == "__main__":
    unittest.main()
