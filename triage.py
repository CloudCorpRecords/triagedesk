#!/usr/bin/env python3
"""
GitHub Issue Triage -> Gmail draft, with an approval gate before sending.

By Rene Turcios. A Composio DevRel take-home sample.

What it teaches, in one small file:

  1. Create a per-user Composio session scoped to two toolkits
     (github + gmail) instead of wiring up two separate integrations.
  2. Search for tools at runtime. A session exposes a few meta-tools
     (search / manage connections / execute); you do NOT load the
     schemas for 2,000+ tools into your context up front.
  3. Let Composio own auth. Connected accounts come from its hosted
     Connect Link OAuth flow; Composio stores and refreshes the tokens.
     This program never sees a GitHub or Gmail password or token.
  4. Execute real tools through the session, then stop at a policy
     boundary: creating a draft is safe, *sending* email is an
     externally visible action, so it pauses for a human decision.

     Instructions are not permissions. The triage rules in this file
     can *propose* a send; they can never *approve* one. Approval
     lives outside the model, in the gate at the bottom of the flow.

Modes
-----
DEMO (default): stdlib only, no key, no network. Every line is
labelled [SIMULATED]. Same control flow as live mode.

LIVE (--live): real Composio REST calls (also stdlib only, via
urllib). Needs COMPOSIO_API_KEY in the environment or in a local
.env file, plus GitHub and Gmail connected in your Composio project.
With no key it fails honestly and tells you how to fix that. It
never falls back to simulated data and calls it live.

Usage
-----
    python3 triage.py                                  # demo; gate prompts in a terminal, denies by default
    python3 triage.py --deny                           # demo, explicit deny
    python3 triage.py --approve                        # demo, approve the (simulated) send
    python3 triage.py --owner ComposioHQ --repo composio --limit 5
    python3 triage.py --live --to you@example.com      # real run; gate prompts you
    python3 triage.py --live --approve --to you@example.com
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

BASE_URL = "https://backend.composio.dev"
TOOLKITS = ["github", "gmail"]
DEFAULT_USER_ID = "triage-user"

# ---------------------------------------------------------------------------
# Triage rules
#
# Intentionally simple, and intentionally visible. The point of this
# sample is the Composio flow, not the classifier. Every rule is a
# label check a reader can predict before running the code; swap in
# an LLM or your own routing table here if you need more.
#
# Rules are checked top to bottom, first match wins.
# ---------------------------------------------------------------------------

TRIAGE_RULES = [
    # (labels, priority, owner, note)
    ({"auth", "security"}, "P1", "auth-team",
     "Possible auth/security regression - route to the auth owners today."),
    ({"cli"}, "P2", "cli-team",
     "User-facing CLI issue - visible to every developer who runs the tool."),
    ({"bug"}, "P2", "maintainers",
     "Reported bug with no narrower owner - route to the maintainers."),
    ({"docs", "documentation"}, "P3", "docs-team",
     "Documentation fix - usually quick, and a good first contribution."),
    ({"enhancement", "feature"}, "P3", "maintainers",
     "Feature request - backlog it and let a human judge demand."),
]

DEFAULT_TRIAGE = ("P3", "maintainers",
                  "No label matched a rule - a human should take a first look.")


def normalize_labels(raw_labels):
    """GitHub returns labels as strings or as {'name': ...} dicts.

    Matching is case-insensitive and whitespace-tolerant, because
    GitHub preserves the case a human typed ("Auth", " auth ") while
    the rules are written in lower case. Duplicates collapse in the
    set. Anything that is not a usable name (a dict with no "name",
    a number, an empty string) is skipped, never guessed at.
    """
    if isinstance(raw_labels, str):
        raw_labels = [raw_labels]
    if isinstance(raw_labels, dict):
        # One label object on its own, not wrapped in a list.
        raw_labels = [raw_labels]
    if not isinstance(raw_labels, (list, tuple, set)):
        return set()
    labels = set()
    for label in raw_labels:
        if isinstance(label, dict):
            label = label.get("name", "")
        if isinstance(label, str) and label.strip():
            labels.add(label.strip().lower())
    return labels


def normalize_issue(raw):
    """Reduce a GitHub-shaped issue dict to the fields triage needs.

    A non-dict item is a shape this program does not understand, so
    it raises instead of producing a plausible-looking empty issue.
    """
    if not isinstance(raw, dict):
        raise ValueError(f"issue item is not an object: {type(raw).__name__}")
    number = raw.get("number")
    if not isinstance(number, int) or isinstance(number, bool):
        # Every downstream step keys on the issue number (the log
        # line, the summary, the link back). An item without a real
        # one is a malformed response, and "#None" in a summary
        # would be a plausible-looking wrong answer - so this
        # raises, like the non-dict case above.
        raise ValueError(f"issue item has no usable number: {number!r}")
    user = raw.get("user")
    if not isinstance(user, dict):
        user = {}
    title = raw.get("title")
    return {
        "number": number,
        "title": title.strip() if isinstance(title, str) and title.strip()
                 else "(untitled)",
        "labels": sorted(normalize_labels(raw.get("labels"))),
        "author": raw.get("author") or user.get("login") or "unknown",
        "url": raw.get("html_url") or raw.get("url") or "",
        # The GitHub "list issues" endpoint also returns pull requests.
        "is_pull_request": "pull_request" in raw,
    }


def triage_issue(issue):
    """Apply TRIAGE_RULES to one normalized issue. Returns a new dict."""
    labels = set(issue.get("labels") or [])
    for rule_labels, priority, owner, note in TRIAGE_RULES:
        if labels & rule_labels:
            return {**issue, "priority": priority, "owner": owner, "note": note}
    priority, owner, note = DEFAULT_TRIAGE
    return {**issue, "priority": priority, "owner": owner, "note": note}


def format_summary(owner, repo, triaged):
    """The plain-text triage summary that becomes the email body."""
    lines = [
        f"GitHub issue triage for {owner}/{repo}",
        f"{len(triaged)} open issue(s) triaged.",
        "",
    ]
    if not triaged:
        # Zero is a real answer, not an error: say it plainly. The
        # flow still creates the draft, so the run leaves the same
        # artifact whether the repo is busy or quiet.
        lines.append("No open issues to triage in this repo right now.")
        lines.append("")
    for item in triaged:
        label_text = ", ".join(item["labels"]) or "no labels"
        lines.append(
            f"#{item['number']} [{item['priority']} -> {item['owner']}] "
            f"{item['title']}"
        )
        lines.append(f"    Labels: {label_text} | Reported by: {item['author']}")
        lines.append(f"    Note: {item['note']}")
        if item["url"]:
            lines.append(f"    {item['url']}")
    lines += [
        "",
        "Generated by triage.py using Composio (session -> tool search "
        "-> Connect Link auth -> execute).",
        "Sending this summary was gated by a human approval decision.",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Backends
#
# Both backends expose the same small surface - create_session(),
# meta_tools(), authorize(), search_tools(), execute() - so the flow
# below reads identically in demo and live mode. That sameness is the
# teaching point: your application code should not care which apps
# sit behind Composio, only which tool slugs it discovered.
# ---------------------------------------------------------------------------

# Sample issues for DEMO mode only. Clearly fictional numbers/titles
# in the spirit of real triage work; labelled SIMULATED on every line.
SIM_ISSUES = [
    {"number": 101, "title": "CLI: connections list does not show which "
     "account a connection belongs to", "labels": ["cli", "ux"],
     "author": "octocat"},
    {"number": 102, "title": "API-key auth scheme missing generic_key "
     "support", "labels": ["auth", "bug"], "author": "devrel-fan"},
    {"number": 103, "title": "Docs: session example still uses the old "
     "entity_id name", "labels": ["docs"], "author": "new-contributor"},
    {"number": 104, "title": "Webhook retries stop after the first "
     "failure", "labels": ["bug"], "author": "oncall-dev"},
]


class SimulatedBackend:
    """Offline stand-in that mirrors the session surface. No network."""

    label = "SIMULATED"

    def __init__(self):
        self.session_id = None
        self.sent = []          # every send that actually executed
        self.drafts = []        # every draft that was created

    def create_session(self, user_id, toolkits):
        self.session_id = f"sess_sim_{uuid.uuid4().hex[:12]}"
        return self.session_id

    def meta_tools(self):
        return ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS",
                "COMPOSIO_MULTI_EXECUTE_TOOL"]

    def authorize(self, toolkit):
        return {"toolkit": toolkit, "status": "SIMULATED_CONNECTED",
                "note": "live mode returns a hosted Connect Link here"}

    def search_tools(self, query):
        return {"query": query,
                "note": "tool discovered at runtime; its schema was "
                        "never loaded into context up front"}

    def execute(self, tool_slug, arguments=None):
        arguments = arguments or {}
        if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
            return {"successful": True, "data": {"issues": SIM_ISSUES}}
        if tool_slug in ("GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_CREATE_DRAFT"):
            draft = {"draft_id": f"draft_sim_{uuid.uuid4().hex[:8]}",
                     "to": arguments.get("recipient_email") or arguments.get("to"),
                     "subject": arguments.get("subject"),
                     "status": "DRAFT_CREATED (not sent)"}
            self.drafts.append(draft)
            return {"successful": True, "data": draft}
        if tool_slug == "GMAIL_SEND_EMAIL":
            sent = {"status": "SENT (after human approval)", **arguments}
            self.sent.append(sent)
            return {"successful": True, "data": sent}
        return {"successful": False, "error": f"unknown tool {tool_slug}"}


class LiveError(RuntimeError):
    """A live call failed; the message is safe to show (never the key).

    `status` carries the HTTP status when there was one, so callers
    can tell a retryable argument problem (400/422) from an auth or
    rate-limit failure (401/429) - the distinction that decides
    whether a fallback attempt is safe.
    """

    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class LiveBackend:
    """Real Composio calls over the REST API, stdlib urllib only.

    Endpoints (the same surface verified live on 2026-12-18):
      GET  /api/v3/connected_accounts          which apps are connected
      POST /api/v3.1/tool_router/session       create a session
      GET  /api/v3/tools?toolkit_slug=&search= discover tool slugs
      POST /api/v3/tools/execute/<slug>        execute one tool
    """

    label = "LIVE"

    def __init__(self, api_key):
        if not api_key:
            raise LiveError(
                "LIVE mode needs COMPOSIO_API_KEY. Copy .env.example to "
                ".env and add your key (Composio dashboard -> Settings "
                "-> API Keys), or export COMPOSIO_API_KEY. No key, no "
                "live run - this program will not fake live results.")
        self._key = api_key
        self.session_id = None
        self.user_id = None
        self.accounts = {}      # toolkit slug -> connected account id
        self._toolkit_slugs = {}  # toolkit slug -> tool slugs (listed once)
        self.sent = []
        self.drafts = []
        # Injectable so tests can observe delays without sleeping.
        self._sleep = time.sleep

    # Bounded retry policy for _call. A 429 means the request was
    # rejected for rate limiting BEFORE it was processed, so retrying
    # is safe for any method - including the gated send, which cannot
    # be duplicated by a request that never ran. A transient 5xx is
    # murkier (the request may have reached the tool), so those are
    # retried only for GETs, which change nothing. Everything else
    # (401, 404, 400, ...) fails on the first response: retrying
    # cannot fix it. Delays honour Retry-After, capped, with
    # exponential backoff otherwise; after the last attempt the
    # error says exactly how many tries were made.
    MAX_CALL_RETRIES = 2
    RETRYABLE_5XX = (502, 503, 504)
    RETRY_MAX_SECONDS = 10.0

    def _retry_delay(self, exc, attempt):
        headers = getattr(exc, "headers", None) or getattr(exc, "hdrs", None)
        retry_after = None
        if headers is not None:
            try:
                retry_after = headers.get("Retry-After")
            except AttributeError:
                retry_after = None
        if retry_after is not None:
            try:
                return min(max(float(retry_after), 0.0),
                           self.RETRY_MAX_SECONDS)
            except (TypeError, ValueError):
                pass    # an HTTP-date or junk value: fall back to backoff
        return min(1.0 * (2 ** attempt), self.RETRY_MAX_SECONDS)

    # -- one small HTTP helper; the key goes in a header, never a URL --
    def _call(self, method, path, body=None, timeout=30):
        data = json.dumps(body).encode() if body is not None else None
        kept_detail = None    # first real error excerpt across retries
        for attempt in range(self.MAX_CALL_RETRIES + 1):
            req = urllib.request.Request(BASE_URL + path, data=data,
                                         method=method)
            req.add_header("x-api-key", self._key)
            if data is not None:
                req.add_header("Content-Type", "application/json")
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = resp.read().decode("utf-8", errors="replace")
                    return resp.status, _parse_json(raw, method, path)
            except urllib.error.HTTPError as exc:
                # Error bodies are evidence, JSON or not: keep a bounded
                # excerpt either way instead of swallowing the body.
                raw = exc.read().decode("utf-8", errors="replace")
                try:
                    detail = _error_text(json.loads(raw or "{}"))
                except ValueError:
                    detail = raw.strip()[:200] or "no error message returned"
                # A retried attempt may return a thinner body than
                # the first; the final error keeps the best excerpt
                # seen, not the last one.
                if kept_detail is None or \
                        detail != "no error message returned":
                    kept_detail = detail
                detail = kept_detail
                retryable = (exc.code == 429 or
                             (method == "GET"
                              and exc.code in self.RETRYABLE_5XX))
                if retryable and attempt < self.MAX_CALL_RETRIES:
                    self._sleep(self._retry_delay(exc, attempt))
                    continue
                hint = ""
                if exc.code == 401:
                    hint = " (check COMPOSIO_API_KEY)"
                elif exc.code == 429:
                    hint = (f" (rate limited - retried "
                            f"{self.MAX_CALL_RETRIES} times with "
                            f"backoff; wait a minute and re-run)")
                tried = (f" after {attempt + 1} attempts"
                         if attempt else "")
                raise LiveError(f"{method} {path} failed with HTTP "
                                f"{exc.code}{tried}: {detail}{hint}",
                                status=exc.code) from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                reason = getattr(exc, "reason", exc)
                raise LiveError(f"{method} {path} could not reach Composio: "
                                f"{reason}") from exc

    def create_session(self, user_id, toolkits):
        # Connected accounts first: they tell us the real user_id that
        # owns the GitHub/Gmail connections in this Composio project,
        # and whether auth (step 3 of the flow) is already done.
        status, payload = self._call("GET", "/api/v3/connected_accounts")
        if status != 200:
            raise LiveError(f"connected_accounts check failed: "
                            f"{_error_text(payload)}")
        self.user_id = user_id
        adopted_user_id = False
        for account in _items_of(payload):
            if not isinstance(account, dict):
                continue
            slug = ((account.get("toolkit") or {}).get("slug")
                    or account.get("toolkit_slug") or "")
            if slug in toolkits and str(account.get("status", "")).upper() == "ACTIVE":
                self.accounts[slug] = account.get("id")
                # Adopt the user_id of the FIRST active account
                # that carries one, so the choice is deterministic
                # for a given response instead of last-one-wins.
                if account.get("user_id") and not adopted_user_id:
                    self.user_id = account["user_id"]
                    adopted_user_id = True

        status, payload = self._call(
            "POST", "/api/v3.1/tool_router/session",
            {"user_id": self.user_id, "toolkits": {"enable": list(toolkits)}})
        self.session_id = payload.get("session_id") if isinstance(payload, dict) else None
        if status not in (200, 201) or not self.session_id:
            raise LiveError(f"session creation failed: {_error_text(payload)}")
        return self.session_id

    def meta_tools(self):
        # A session exposes meta-tools for search / connections /
        # execution instead of every toolkit schema. The names below
        # are that documented surface; search_tools() below is where
        # the discovery actually happens for this program.
        return ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS",
                "COMPOSIO_MULTI_EXECUTE_TOOL"]

    def authorize(self, toolkit):
        """Auth is Composio's hosted Connect Link flow, not ours.

        If the toolkit is already connected we say so. If it is not,
        we stop honestly and point at the connection step instead of
        pretending an OAuth flow happened inside this script.
        """
        if self.accounts.get(toolkit):
            return {"toolkit": toolkit, "status": "CONNECTED",
                    "note": "connected account found in your Composio project"}
        raise LiveError(
            f"'{toolkit}' is not connected yet. Connect it once in your "
            f"Composio project (Apps -> {toolkit} -> Connect, which opens "
            f"the hosted Connect Link OAuth flow), then re-run. Composio "
            f"stores and refreshes that token; this program never sees it.")

    def _list_tool_slugs(self, toolkit, search=None):
        """List one toolkit's tool slugs, via the API's own search
        when `search` is given. Plain listings are cached per
        toolkit for the life of this backend, so the discovery step
        (search_tools) and every later _find_slug share ONE listing
        per toolkit instead of re-fetching it on every execute.
        An empty listing is not cached: it may be a transient shape,
        and the next caller deserves a fresh look.
        """
        if search is None and toolkit in self._toolkit_slugs:
            return self._toolkit_slugs[toolkit]
        path = f"/api/v3/tools?toolkit_slug={toolkit}&limit=100"
        if search:
            path += f"&search={urllib.parse.quote(search)}"
        _, payload = self._call("GET", path)
        slugs = [t.get("slug", "") for t in _items_of(payload)
                 if isinstance(t, dict)]
        if search is None and slugs:
            self._toolkit_slugs[toolkit] = slugs
        return slugs

    def search_tools(self, query):
        # Discovery is per toolkit in the REST API: list the toolkit's
        # tools, and use the API's own search when a toolkit's first
        # listing page comes back empty. The listings stay cached in
        # _toolkit_slugs, where _find_slug reuses them at execute time.
        found = {}
        for toolkit in TOOLKITS:
            slugs = self._list_tool_slugs(toolkit)
            if not slugs:
                slugs = self._list_tool_slugs(toolkit, search=query)
            found[toolkit] = len(slugs)
        return {"query": query, "tools_found_per_toolkit": found,
                "note": "slugs discovered at runtime, not hard-coded "
                        "schemas loaded up front"}

    def _find_slug(self, toolkit, *keywords, exact=(), exclude=(),
                   search=None):
        """Discover one tool slug, exact names first.

        Order matters, and the order is the lesson from live testing:
        an exact known slug beats a keyword match, and a keyword
        match beats nothing. The API's first search hit is NEVER
        used on its own - a generic search once silently returned
        "issues assigned to me" for "list issues", a plausible tool
        that returns the wrong data (2026-12-21). If nothing matches
        exactly or by keyword, this raises; it does not guess.
        """
        picked = _pick_slug(self._list_tool_slugs(toolkit),
                            exact, keywords, exclude)
        if picked:
            return picked
        if search:
            found = self._list_tool_slugs(toolkit, search=search)
            picked = _pick_slug(found, exact, keywords, exclude)
            if picked:
                return picked
        raise LiveError(f"no tool matching {exact or keywords} found in "
                        f"the '{toolkit}' toolkit - refusing to guess "
                        f"a substitute")

    def execute(self, tool_slug, arguments=None):
        arguments = arguments or {}
        if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
            # The current GitHub toolkit names this tool
            # GITHUB_ISSUES_LIST_FOR_REPO (older docs used
            # GITHUB_LIST_ISSUES_FOR_A_REPOSITORY, which no longer
            # exists). Exact name first, keywords second, and never
            # an arbitrary search hit: a generic match can silently
            # pick "issues assigned to me" and return an empty,
            # wrong result (found in live testing on 2026-12-21).
            slug = self._find_slug(
                "github", "ISSUES_LIST_FOR_REPO",
                exact=("GITHUB_ISSUES_LIST_FOR_REPO",
                       "GITHUB_LIST_REPOSITORY_ISSUES"),
                exclude=("ASSIGNED", "MENTIONED", "CREATED_BY"),
                search="list issues")
            want = arguments.get("limit") or arguments.get("per_page") or 5
            # This tool defaults to per_page=1 (found in live
            # testing on 2026-12-21) - always ask for a real page.
            per_page = arguments.get("per_page") or min(max(want * 3, 10), 100)
            issues = self._fetch_issue_pages(slug, arguments["owner"],
                                             arguments["repo"], want,
                                             per_page)
            return {"successful": True, "data": {"issues": issues}}
        if tool_slug in ("GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_CREATE_DRAFT"):
            slug = self._find_slug(
                "gmail", "CREATE_EMAIL_DRAFT", "CREATE_DRAFT",
                exact=("GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_CREATE_DRAFT"),
                search="create draft")
            payload = self._execute_slug(slug, "gmail", {
                "recipient_email": arguments.get("to"),
                "subject": arguments.get("subject"),
                "body": arguments.get("body")},
                fallback_arguments={
                    "to": arguments.get("to"),
                    "subject": arguments.get("subject"),
                    "body": arguments.get("body")})
            draft = {"draft_id": _extract_draft_id(payload, slug),
                     "to": arguments.get("to"),
                     "subject": arguments.get("subject"),
                     "status": "DRAFT_CREATED (not sent)"}
            self.drafts.append(draft)
            return {"successful": True, "data": draft}
        if tool_slug == "GMAIL_SEND_EMAIL":
            slug = self._find_slug(
                "gmail", "SEND_EMAIL", "SEND_MESSAGE",
                exact=("GMAIL_SEND_EMAIL",), search="send email")
            payload = self._execute_slug(slug, "gmail", {
                "recipient_email": arguments.get("to"),
                "subject": arguments.get("subject"),
                "body": arguments.get("body")},
                fallback_arguments={
                    "to": arguments.get("to"),
                    "subject": arguments.get("subject"),
                    "body": arguments.get("body")})
            sent = {"status": "SENT (after human approval)", **arguments}
            self.sent.append(sent)
            return {"successful": True, "data": payload.get("data") or sent}
        return {"successful": False, "error": f"unknown tool {tool_slug}"}

    # At most this many pages are fetched for one triage run. The
    # cap keeps the sample bounded and honest: if a repo needs more
    # than that to fill the limit, the summary says how many it got.
    MAX_ISSUE_PAGES = 3

    def _fetch_issue_pages(self, slug, owner, repo, want, per_page):
        """Fetch issue pages until `want` real issues are in hand.

        The list-issues endpoint mixes pull requests into the page,
        so one page can be all PRs and yield zero issues while more
        issues sit on the next page. Filtering happens in the flow,
        so this loop counts non-PR items itself and keeps paging
        (up to MAX_ISSUE_PAGES) instead of letting PRs starve the
        limit. Page 1 is requested exactly as the verified live call
        was (no `page` argument); later pages pass it explicitly.

        Two defences against a tool that does not honour the page
        argument the way this code expects (the argument shape was
        the one unverified corner of the first live runs):
        - Pages are de-duplicated by issue number/id, so a repeated
          page can never inflate the count or the summary.
        - If a full page comes back with ZERO new items, the page
          argument was most likely ignored. That page is retried
          once with the alternate `page_number` shape, and if the
          alternate shape yields new items it is used for the rest
          of the run. If it also yields nothing new, paging stops:
          the tool is returning the same page forever, and believing
          it would report duplicates as fresh issues.
        """
        collected = []
        seen = set()
        page_key = "page"     # verified live shape; alt is page_number
        for page in range(1, self.MAX_ISSUE_PAGES + 1):
            arguments = {"owner": owner, "repo": repo, "state": "open",
                         "per_page": per_page}
            if page > 1:
                arguments[page_key] = page
            batch = _extract_issues(
                self._execute_slug(slug, "github", arguments))
            fresh = self._absorb_page(batch, collected, seen)
            if (page > 1 and fresh == 0 and len(batch) >= per_page
                    and page_key == "page"):
                # Full page, nothing new: the `page` argument was
                # probably ignored. One retry with the other shape.
                arguments = {"owner": owner, "repo": repo,
                             "state": "open", "per_page": per_page,
                             "page_number": page}
                batch = _extract_issues(
                    self._execute_slug(slug, "github", arguments))
                fresh = self._absorb_page(batch, collected, seen)
                if fresh:
                    page_key = "page_number"
            real = [i for i in collected
                    if isinstance(i, dict) and "pull_request" not in i]
            if len(real) >= want or len(batch) < per_page or fresh == 0:
                break
        return collected

    @staticmethod
    def _absorb_page(batch, collected, seen):
        """Append a page's new items to `collected`; return the count
        of items that were actually new. Identity is the issue
        number (falling back to id, then to the item's own repr for
        items that carry neither - those can still repeat across
        pages, so the repr at least keeps exact repeats out)."""
        fresh = 0
        for item in batch:
            if isinstance(item, dict):
                key = item.get("number", item.get("id"))
                if key is None:
                    key = repr(sorted(item.items(), key=repr))
            else:
                key = repr(item)
            if key in seen:
                continue
            seen.add(key)
            collected.append(item)
            fresh += 1
        return fresh

    def _execute_slug(self, slug, toolkit, arguments, fallback_arguments=None):
        account_id = self.accounts.get(toolkit)
        if not account_id:
            raise LiveError(f"no ACTIVE connected account for '{toolkit}'")
        body = {"connected_account_id": account_id, "arguments": arguments,
                "user_id": self.user_id}
        try:
            status, payload = self._call(
                "POST", f"/api/v3/tools/execute/{slug}", body)
        except LiveError as exc:
            # The fallback argument shape is retried ONLY when the
            # API rejected the arguments themselves (400/422). On an
            # auth, not-found, or rate-limit failure a blind retry
            # cannot help - and on a send it could duplicate the
            # externally visible action the gate just approved once.
            if fallback_arguments is None or exc.status not in (400, 422):
                raise
            body = {"connected_account_id": account_id,
                    "arguments": fallback_arguments, "user_id": self.user_id}
            status, payload = self._call(
                "POST", f"/api/v3/tools/execute/{slug}", body)
        if status != 200:
            raise LiveError(f"executing {slug} failed with HTTP {status}: "
                            f"{_error_text(payload)}", status=status)
        # HTTP 200 is not the whole story: Composio tool responses
        # can carry their own failure flag. Trusting the transport
        # alone is how a failed call becomes a silent wrong result.
        if isinstance(payload, dict) and payload.get("successful") is False:
            raise LiveError(f"executing {slug} reported failure: "
                            f"{_error_text(payload)}")
        return payload


def _pick_slug(slugs, exact=(), keywords=(), exclude=()):
    """Choose a slug from a candidate list. Pure function, tested.

    Exact names win, in the order given. Otherwise the first
    keyword (in order) with any candidate wins, preferring the
    shortest candidate - the toolkit's own canonical tool is
    usually the plain name, while longer matches tend to be
    variants ("..._BY_ID", "..._FOR_ME"). Candidates containing an
    `exclude` fragment are never picked by keyword: for issue
    listing, tools about issues *assigned to me* are a different
    question than issues *on a repository*.
    """
    usable = [s for s in slugs if isinstance(s, str) and s]
    by_upper = {s.upper(): s for s in usable}
    for name in exact:
        if name.upper() in by_upper:
            return by_upper[name.upper()]
    excluded = tuple(fragment.upper() for fragment in exclude)
    for keyword in keywords:
        candidates = [s for s in usable
                      if keyword.upper() in s.upper()
                      and not any(f in s.upper() for f in excluded)]
        if candidates:
            return sorted(candidates, key=lambda s: (len(s), s))[0]
    return None


def _parse_json(raw, method, path):
    """Parse a response body; a non-JSON body is a failure, said so."""
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise LiveError(f"{method} {path} returned a non-JSON response "
                        f"({raw.strip()[:120]!r})") from exc


def _items_of(payload):
    if isinstance(payload, dict):
        for key in ("items", "data", "results", "tools"):
            if isinstance(payload.get(key), list):
                return payload[key]
    return payload if isinstance(payload, list) else []


def _error_text(payload):
    if isinstance(payload, dict):
        for key in ("message", "error", "detail"):
            value = payload.get(key)
            if isinstance(value, str) and value:
                return value[:200]
            if isinstance(value, dict) and isinstance(value.get("message"), str):
                return value["message"][:200]
    return "no error message returned"


def _extract_issues(payload):
    """Pull the issue list out of the envelope the tool returns.

    Known shapes only. A list that is present but empty is a real
    answer (zero issues). An envelope with NO list where one is
    expected is a shape this program does not understand, and it
    raises: returning [] there would report "0 issues" for a repo
    that may be full of them - the exact silent-wrong failure the
    live bugs in RUN-LOG.txt taught us to refuse.
    """
    data = payload.get("data") if isinstance(payload, dict) else payload
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        # Live shape (verified 2026-12-21): the GitHub issue list
        # comes back under data.details. Other tools use the
        # plainer keys below, and some nest under response_data.
        for key in ("details", "issues", "items", "results"):
            if isinstance(data.get(key), list):
                return data[key]
        response_data = data.get("response_data")
        if isinstance(response_data, list):
            return response_data
        if isinstance(response_data, dict):
            for key in ("details", "issues", "items", "results"):
                if isinstance(response_data.get(key), list):
                    return response_data[key]
        raise LiveError(
            f"issue response has no list under data (keys present: "
            f"{sorted(data) or 'none'}) - refusing to call that "
            f"'0 issues'")
    raise LiveError(
        f"issue response data is a {type(data).__name__}, not a list "
        f"or object - refusing to guess")


def _extract_draft_id(payload, slug):
    """The created draft's id, or a loud failure.

    Live shape (verified 2026-12-21): data.response_data.id; older
    shapes put it at data.id / data.draft_id. A create call that
    returns no id at all cannot be verified in Drafts later, so it
    is reported as a failure instead of a draft named "None".
    """
    data = payload.get("data") if isinstance(payload, dict) else None
    if isinstance(data, dict):
        response_data = data.get("response_data")
        if isinstance(response_data, dict):
            for key in ("id", "draft_id"):
                if response_data.get(key):
                    return response_data[key]
        for key in ("id", "draft_id"):
            if data.get(key):
                return data[key]
    raise LiveError(f"executing {slug} returned no draft id - the "
                    f"draft cannot be verified, so this run is a "
                    f"failure, not a success")


# ---------------------------------------------------------------------------
# The approval gate
#
# This is the whole governance point in ~15 lines. The flow above can
# read issues and create a draft on its own. Sending is different:
# it leaves the building. So the decision is made here, by a human
# (stdin prompt, or an explicit --approve / --deny flag for scripted
# runs), never by the triage code and never by a model.
# Default when nobody decides: deny. Safe beats sorry.
# ---------------------------------------------------------------------------

def make_gate_decision(approve=False, deny=False, interactive=False,
                       input_fn=input, out=print):
    """Return True only for an explicit human approval."""
    if approve and deny:
        raise ValueError("--approve and --deny cannot be used together")
    if approve:
        return True
    if deny:
        return False
    if interactive:
        try:
            answer = input_fn(
                "APPROVAL GATE: send the triage summary email now? "
                "Type 'yes' to send, anything else to keep it as a draft: ")
        except EOFError:
            # Ctrl-D / closed stdin at the prompt is not a yes.
            return False
        return answer.strip().lower() in ("y", "yes")
    out("No --approve flag and no interactive prompt: defaulting to DENY. "
        "The draft stays unsent.")
    return False


# ---------------------------------------------------------------------------
# The flow - identical in both modes, which is the point.
# ---------------------------------------------------------------------------

def run_flow(backend, owner="ComposioHQ", repo="composio", limit=5,
             recipient="team@example.com", user_id=DEFAULT_USER_ID,
             decide=None):
    """Run session -> search -> auth -> execute -> draft -> gate.

    `decide` is a zero-argument callable returning True (send) or
    False (keep the draft). Returns (result_dict, log_lines).
    """
    if limit < 1:
        raise ValueError("--limit must be at least 1")
    if not owner or not repo:
        raise ValueError("owner and repo must both be non-empty")
    if "/" in owner or "/" in repo:
        raise ValueError("owner and repo are separate arguments "
                         "(--owner ComposioHQ --repo composio), "
                         "not one 'owner/repo' string")
    if not recipient or "@" not in recipient:
        raise ValueError(f"recipient {recipient!r} does not look like "
                         f"an email address")
    tag = backend.label
    log = []

    def say(message):
        log.append(f"[{tag}] {message}")

    session_id = backend.create_session(user_id, TOOLKITS)
    say(f"Step 1 of 4 - Session: {session_id} "
        f"(user_id={user_id}, toolkits: {', '.join(TOOLKITS)})")

    meta = backend.meta_tools()
    say(f"Step 2 of 4 - Tool search: the session exposes {len(meta)} "
        f"meta-tools, not thousands of toolkit schemas")
    say(f"  Meta-tools: {', '.join(meta)}")

    for toolkit in TOOLKITS:
        conn = backend.authorize(toolkit)
        say(f"Step 3 of 4 - Auth: {toolkit} -> {conn['status']} "
            f"via hosted Connect Link")

    search = backend.search_tools("list GitHub issues")
    found = search.get("tools_found_per_toolkit") if isinstance(search, dict) else None
    if found:
        counts = " + ".join(f"{n} {tk}" for tk, n in found.items())
        say(f"Step 4 of 4 - Tool search: {counts} tools found at runtime; "
            f"slugs discovered, not hard-coded")
    else:
        say("Step 4 of 4 - Tool search: 'list GitHub issues' "
            "- tools discovered at runtime, schemas not loaded up front")

    result = backend.execute(
        "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY",
        {"owner": owner, "repo": repo, "state": "open",
         # Fetch extra: the list also contains pull requests,
         # which are filtered out below before the limit applies.
         # The live backend pages further when a page is all PRs.
         "limit": limit,
         "per_page": min(max(limit * 3, 10), 100)})
    if not result.get("successful"):
        raise RuntimeError(f"issue listing failed: {result.get('error')}")
    data = result.get("data")
    if not isinstance(data, dict) or not isinstance(data.get("issues"), list):
        # A backend that answers success with a shape the flow
        # cannot read must not decay into "0 issues" by default.
        raise RuntimeError(f"issue listing returned an unexpected "
                           f"shape: {type(data).__name__}")
    raw_issues = data["issues"]
    issues = [normalize_issue(raw) for raw in raw_issues]
    issues = [i for i in issues if not i["is_pull_request"]][:limit]
    triaged = [triage_issue(i) for i in issues]
    say(f"Triage - {owner}/{repo}: {len(triaged)} open issue(s)")
    if triaged:
        num_w = max(len(str(i["number"])) for i in triaged)
        own_w = max(len(i["owner"]) for i in triaged)
        for item in triaged:
            say(f"  #{item['number']:>{num_w}}  {item['priority']}  "
                f"{item['owner']:<{own_w}}  {item['title']}")
    else:
        say("  (no open issues to triage right now)")

    subject = f"GitHub triage summary - {owner}/{repo}"
    body = format_summary(owner, repo, triaged)
    draft_result = backend.execute(
        "GMAIL_CREATE_EMAIL_DRAFT",
        {"to": recipient, "subject": subject, "body": body})
    if not draft_result.get("successful"):
        raise RuntimeError(f"draft creation failed: {draft_result.get('error')}")
    draft = draft_result.get("data")
    if not isinstance(draft, dict) or not draft.get("draft_id"):
        raise RuntimeError("draft creation returned an unexpected "
                           "shape: no draft id to verify in Drafts")
    say(f"Draft - created in Gmail (id {draft.get('draft_id')}), "
        f"to {recipient}; not sent")

    # The gate. Everything above was read/draft work the program may
    # do alone. Sending crosses to an outside party, so it stops here.
    say("APPROVAL GATE - sending is externally visible, so a human decides:")
    say(f"  '{subject}' -> {recipient}")
    say("  The agent cannot approve its own send.")
    approved = bool(decide()) if decide else False
    sent = False
    if approved:
        send_result = backend.execute(
            "GMAIL_SEND_EMAIL",
            {"to": recipient, "subject": subject, "body": body})
        sent = bool(send_result.get("successful"))
        say(f"Gate decision: APPROVED - GMAIL_SEND_EMAIL executed; "
            f"summary sent to {recipient}")
    else:
        say("Gate decision: DENIED - send not executed; "
            "the draft stays in Gmail Drafts, unsent")

    say(f"Outcome: {len(triaged)} issue(s) triaged -> Gmail draft created "
        f"-> send {'went out after human approval' if sent else 'held at the gate'}.")
    say("Composio handled: session, tool search, Connect Link auth, "
        "token storage and refresh, tool execution.")
    say("Not built here: two OAuth apps, token-refresh jobs, "
        "or the GitHub and Gmail API schemas.")

    return ({"triaged": triaged, "draft": draft, "sent": sent,
             "session_id": session_id}, log)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def load_env_file(path=None):
    """Tiny .env loader (stdlib only, so demo mode needs no deps).

    Tolerates the shapes people actually write: an optional
    `export ` prefix, whitespace around the `=`, and one layer of
    matching quotes around the value. Existing environment
    variables always win (setdefault), so an exported key is never
    shadowed by a stale .env line.
    """
    path = Path(path) if path is not None else Path(__file__).with_name(".env")
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line.startswith("export "):
                line = line[len("export "):].lstrip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] \
                        and value[0] in ("'", '"'):
                    value = value[1:-1]
                os.environ.setdefault(key.strip(), value)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="GitHub issue triage -> Gmail draft, approval-gated send.")
    parser.add_argument("--live", action="store_true",
                        help="real Composio calls (needs COMPOSIO_API_KEY)")
    parser.add_argument("--owner", default="ComposioHQ")
    parser.add_argument("--repo", default="composio")
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--to", default="team@example.com",
                        help="recipient for the draft / gated send")
    parser.add_argument("--user-id", default=DEFAULT_USER_ID)
    parser.add_argument("--approve", action="store_true",
                        help="approve the send at the gate (scripted runs)")
    parser.add_argument("--deny", action="store_true",
                        help="deny the send at the gate (scripted runs)")
    args = parser.parse_args(argv)

    # Validate the gate flags BEFORE any backend exists: discovering
    # "--approve and --deny" only at the gate would mean a session
    # was created and a draft written for a run that can never
    # legitimately finish.
    if args.approve and args.deny:
        print("[ERROR] --approve and --deny cannot be used together",
              file=sys.stderr)
        return 2

    load_env_file()

    if args.live:
        try:
            backend = LiveBackend(os.environ.get("COMPOSIO_API_KEY", ""))
        except LiveError as exc:
            print(f"[LIVE] {exc}", file=sys.stderr)
            return 2
    else:
        backend = SimulatedBackend()
        print("[SIMULATED] DEMO MODE - no key, no network; "
              "every result below is simulated.")
        print("[SIMULATED] For the real flow: --live with "
              "COMPOSIO_API_KEY set.")

    interactive = (not args.approve and not args.deny
                   and sys.stdin.isatty())

    # The gate's default-deny notice is collected, not printed on
    # the spot: make_gate_decision runs INSIDE run_flow, whose log
    # lines are only printed when the flow returns, so a direct
    # print would land at the top of the output, above Step 1,
    # and without the mode label every other line carries.
    gate_notes = []

    def decide():
        return make_gate_decision(
            approve=args.approve, deny=args.deny,
            interactive=interactive,
            out=lambda message: gate_notes.append(
                f"[{backend.label}] {message}"))

    try:
        _, log = run_flow(backend, owner=args.owner, repo=args.repo,
                          limit=args.limit, recipient=args.to,
                          user_id=args.user_id, decide=decide)
    except (LiveError, RuntimeError, ValueError) as exc:
        print(f"[{backend.label}] FAILED: {exc}", file=sys.stderr)
        return 1
    for line in log:
        print(line)
    for note in gate_notes:
        print(note)
    return 0


if __name__ == "__main__":
    sys.exit(main())
