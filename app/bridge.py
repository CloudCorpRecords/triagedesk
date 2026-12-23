#!/usr/bin/env python3
"""
Thin JSON-over-stdio bridge between the Electron app and ../triage.py.

This script imports triage.py directly without modifying triage.py's
code or tested behavior. It provides:
  1. `check`      - verifies the Composio key (from COMPOSIO_API_KEY env)
                    and checks whether GitHub and Gmail are connected.
  2. `list_repos` - uses the connected GitHub account via Composio to list
                    the user's repositories for one-click project picking.
  3. `run`        - runs triage.run_flow() in live or sample mode, emitting
                    plain structured progress events + optional developer
                    trace events over stdout, and pausing inside run_flow()'s
                    decide() callback until Electron sends the human decision
                    (and any draft edits) over stdin.

Never prints or logs COMPOSIO_API_KEY.
"""

import json
import os
import sys
from pathlib import Path

# Import triage.py from the parent project folder (dev) or alongside bridge.py (packaged).
_BRIDGE_DIR = Path(__file__).resolve().parent
ROOT_DIR = _BRIDGE_DIR.parent if (_BRIDGE_DIR.parent / "triage.py").exists() else _BRIDGE_DIR
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import triage  # noqa: E402


def emit(payload):
    """Write one JSON line to stdout and flush immediately."""
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def sanitize_text(text, api_key=""):
    """Ensure an API key can never leak into any message."""
    out = str(text or "")
    if api_key and api_key in out:
        out = out.replace(api_key, "[redacted]")
    return out


def classify_error(exc, api_key=""):
    """Map triage.py exceptions into plain-language error codes for the UI."""
    msg = sanitize_text(exc, api_key)
    low = msg.lower()
    status = getattr(exc, "status", None)

    if status == 401 or "401" in low or "composio_api_key" in low or "unauthorized" in low:
        return "invalid_key", msg
    if "'github' is not connected" in low or "no active connected account for 'github'" in low:
        return "github_not_connected", msg
    if "'gmail' is not connected" in low or "no active connected account for 'gmail'" in low:
        return "gmail_not_connected", msg
    if status == 404 or "404" in low or "not found" in low:
        return "repo_not_found", msg
    if status == 429 or "rate limit" in low or "429" in low:
        return "rate_limited", msg
    if "could not reach composio" in low or "nodename" in low or "timed out" in low or "network" in low:
        return "network_error", msg
    if isinstance(exc, ValueError):
        return "invalid_input", msg
    return "unknown", msg


def apply_custom_teams(teams, custom_rules=None):
    """Apply user-configured team names & optional plain-English rules in memory
    for this bridge process only.

    triage.py on disk is never modified. If the user left custom team
    names blank, clear plain-language defaults are used in the UI/summary.
    """
    teams = teams if isinstance(teams, dict) else {}
    auth_team = (teams.get("auth") or "").strip() or "Security & Login"
    cli_team = (teams.get("cli") or "").strip() or "App & Tools"
    bug_team = (teams.get("bug") or "").strip() or "Product & Bugs"
    docs_team = (teams.get("docs") or "").strip() or "Help & Docs"
    default_team = (teams.get("default") or "").strip() or "General Team"

    extra_rules = []
    if isinstance(custom_rules, list):
        for rule in custom_rules:
            if not isinstance(rule, dict):
                continue
            kw_raw = str(rule.get("keyword") or "").strip()
            if not kw_raw:
                continue
            labels = {k.strip().lower() for k in kw_raw.split(",") if k.strip()}
            if not labels:
                continue
            prio = rule.get("priority") if rule.get("priority") in ("P1", "P2", "P3") else "P2"
            owner = str(rule.get("owner") or "").strip() or default_team
            note = str(rule.get("note") or "").strip() or f"Matched your custom rule for '{kw_raw}'."
            extra_rules.append((labels, prio, owner, note))

    triage.TRIAGE_RULES = extra_rules + [
        ({"auth", "security"}, "P1", auth_team,
         "Possible login or security issue — should be checked today."),
        ({"cli"}, "P2", cli_team,
         "Customer-facing tool issue — worth addressing soon."),
        ({"bug"}, "P2", bug_team,
         "Reported bug — needs a look from the team."),
        ({"docs", "documentation"}, "P3", docs_team,
         "Help or documentation update — usually quick to fix."),
        ({"enhancement", "feature"}, "P3", default_team,
         "Feature request — save for planning when you have time."),
    ]
    triage.DEFAULT_TRIAGE = (
        "P3",
        default_team,
        "No automatic category matched — worth a quick human look.",
    )


class ObservingBackend:
    """Thin delegating wrapper around LiveBackend or SimulatedBackend.

    Leaves every backend call untouched while emitting:
      - plain-English step events for the main UI
      - structured Composio trace events for the optional Developer View
    Also supports optional user edits to the approved email subject/body
    when GMAIL_SEND_EMAIL runs after human approval.
    """

    def __init__(self, inner, mode, api_key=""):
        self._inner = inner
        self._mode = mode
        self._api_key = api_key
        self.label = inner.label
        self.last_draft_args = {}
        self.edited_send = None

    def _trace(self, stage, title, detail):
        emit({
            "type": "trace",
            "mode": self._mode,
            "stage": stage,
            "title": title,
            "detail": sanitize_text(detail, self._api_key),
        })

    def create_session(self, user_id, toolkits):
        emit({"type": "step", "step": "connecting"})
        session_id = self._inner.create_session(user_id, toolkits)
        # In projects where GitHub and Gmail were connected under different
        # Composio user_ids, pair each toolkit's connected_account_id with its
        # own exact user_id in memory (without modifying triage.py on disk).
        if hasattr(self._inner, "_call") and hasattr(self._inner, "_execute_slug"):
            try:
                status, payload = self._inner._call("GET", "/api/v3/connected_accounts")
                if status == 200:
                    tk_users = {}
                    for acct in triage._items_of(payload):
                        if not isinstance(acct, dict):
                            continue
                        slug = ((acct.get("toolkit") or {}).get("slug") or acct.get("toolkit_slug") or "").lower()
                        if slug in toolkits and str(acct.get("status", "")).upper() == "ACTIVE":
                            self._inner.accounts[slug] = acct.get("id")
                            if acct.get("user_id"):
                                tk_users[slug] = acct["user_id"]
                    if tk_users:
                        orig_exec = self._inner._execute_slug

                        def paired_exec(slug, toolkit, arguments, fallback_arguments=None):
                            if toolkit in tk_users:
                                self._inner.user_id = tk_users[toolkit]
                            return orig_exec(slug, toolkit, arguments, fallback_arguments=fallback_arguments)

                        self._inner._execute_slug = paired_exec
            except Exception:
                pass
        self._trace(
            "session",
            "Per-user Composio session created",
            f"POST /api/v3.1/tool_router/session -> {session_id} (toolkits: {', '.join(toolkits)})",
        )
        return session_id

    def meta_tools(self):
        tools = self._inner.meta_tools()
        self._trace(
            "meta_tools",
            f"Session exposes {len(tools)} meta-tools (not 2,000+ schemas)",
            ", ".join(tools),
        )
        return tools

    def authorize(self, toolkit):
        conn = self._inner.authorize(toolkit)
        self._trace(
            "auth",
            f"Hosted Connect Link auth verified: {toolkit}",
            f"status={conn.get('status')} — tokens stay in Composio, never in this app",
        )
        return conn

    def search_tools(self, query):
        res = self._inner.search_tools(query)
        found = res.get("tools_found_per_toolkit") if isinstance(res, dict) else None
        if found:
            counts = " + ".join(f"{n} {tk}" for tk, n in found.items())
            detail = f"GET /api/v3/tools -> discovered {counts} tools at runtime"
        else:
            detail = "Tools discovered at runtime (simulated backend)"
        self._trace("search", "Runtime tool discovery", detail)
        return res

    def execute(self, tool_slug, arguments=None):
        arguments = dict(arguments or {})
        if tool_slug == "GITHUB_LIST_ISSUES_FOR_A_REPOSITORY":
            emit({"type": "step", "step": "fetching"})
            result = self._inner.execute(tool_slug, arguments)
            count = len((result.get("data") or {}).get("issues") or [])
            self._trace(
                "execute_github",
                "Executed GitHub issue list tool",
                f"GITHUB_ISSUES_LIST_FOR_REPO ({arguments.get('owner')}/{arguments.get('repo')}) -> {count} raw item(s)",
            )
            emit({"type": "step", "step": "sorting"})
            return result
        if tool_slug in ("GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_CREATE_DRAFT"):
            emit({"type": "step", "step": "drafting"})
            self.last_draft_args = dict(arguments)
            result = self._inner.execute(tool_slug, arguments)
            draft_id = (result.get("data") or {}).get("draft_id", "")
            self._trace(
                "execute_draft",
                "Executed Gmail draft creation (safe, unsent)",
                f"GMAIL_CREATE_EMAIL_DRAFT -> draft_id={draft_id} to {arguments.get('to')}",
            )
            return result
        if tool_slug == "GMAIL_SEND_EMAIL":
            emit({"type": "step", "step": "sending"})
            if isinstance(self.edited_send, dict):
                if self.edited_send.get("subject"):
                    arguments["subject"] = self.edited_send["subject"]
                if self.edited_send.get("body"):
                    arguments["body"] = self.edited_send["body"]
            result = self._inner.execute(tool_slug, arguments)
            self._trace(
                "execute_send",
                "Executed Gmail send (after human approval)",
                f"GMAIL_SEND_EMAIL -> sent to {arguments.get('to')}",
            )
            return result
        return self._inner.execute(tool_slug, arguments)

    @property
    def drafts(self):
        return self._inner.drafts

    @property
    def sent(self):
        return self._inner.sent


def _extract_repos(payload):
    """Pull repository items from a Composio GitHub list-repos response."""
    data = payload.get("data") if isinstance(payload, dict) else payload
    candidates = []
    if isinstance(data, list):
        candidates = data
    elif isinstance(data, dict):
        for key in ("details", "repositories", "repos", "items", "results"):
            if isinstance(data.get(key), list):
                candidates = data[key]
                break
        if not candidates and isinstance(data.get("response_data"), list):
            candidates = data["response_data"]
        elif not candidates and isinstance(data.get("response_data"), dict):
            rd = data["response_data"]
            for key in ("details", "repositories", "repos", "items", "results"):
                if isinstance(rd.get(key), list):
                    candidates = rd[key]
                    break

    repos = []
    seen = set()
    for item in candidates:
        if not isinstance(item, dict):
            continue
        full_name = item.get("full_name") or ""
        name = item.get("name") or ""
        owner_obj = item.get("owner")
        owner = owner_obj.get("login") if isinstance(owner_obj, dict) else (owner_obj if isinstance(owner_obj, str) else "")
        if (not owner or not name) and "/" in full_name:
            parts = full_name.split("/", 1)
            owner = owner or parts[0]
            name = name or parts[1]
        if owner and name:
            key = f"{owner}/{name}"
            if key not in seen:
                seen.add(key)
                repos.append({
                    "owner": owner,
                    "repo": name,
                    "fullName": key,
                    "private": bool(item.get("private")),
                })
    return repos


def cmd_check():
    api_key = os.environ.get("COMPOSIO_API_KEY", "").strip()
    if not api_key:
        emit({
            "ok": False,
            "keyValid": False,
            "github": False,
            "gmail": False,
            "errorCode": "missing_key",
        })
        return 0

    try:
        backend = triage.LiveBackend(api_key)
        status, payload = backend._call("GET", "/api/v3/connected_accounts")
        if status != 200:
            emit({
                "ok": False,
                "keyValid": False,
                "github": False,
                "gmail": False,
                "errorCode": "invalid_key",
            })
            return 0
        accounts = {}
        for account in triage._items_of(payload):
            if not isinstance(account, dict):
                continue
            slug = (
                (account.get("toolkit") or {}).get("slug")
                or account.get("toolkit_slug")
                or ""
            ).lower()
            if slug in ("github", "gmail") and str(account.get("status", "")).upper() == "ACTIVE":
                accounts[slug] = True
        emit({
            "ok": True,
            "keyValid": True,
            "github": bool(accounts.get("github")),
            "gmail": bool(accounts.get("gmail")),
        })
        return 0
    except Exception as exc:
        code, detail = classify_error(exc, api_key)
        emit({
            "ok": False,
            "keyValid": code != "invalid_key",
            "github": False,
            "gmail": False,
            "errorCode": code,
            "detail": detail,
        })
        return 0


def cmd_list_repos():
    """List repositories from the user's connected GitHub account via Composio."""
    api_key = os.environ.get("COMPOSIO_API_KEY", "").strip()
    if not api_key:
        emit({"ok": False, "repos": [], "errorCode": "missing_key"})
        return 0

    try:
        backend = triage.LiveBackend(api_key)
        backend.create_session(triage.DEFAULT_USER_ID, ["github"])
        backend.authorize("github")
        slug = backend._find_slug(
            "github",
            "LIST_REPOS_FOR_AUTHENTICATED_USER",
            "LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
            "REPOS_LIST_FOR_AUTHENTICATED_USER",
            "LIST_REPOSITORIES",
            exact=(
                "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
                "GITHUB_REPOS_LIST_FOR_AUTHENTICATED_USER",
                "GITHUB_LIST_REPOS_FOR_AUTHENTICATED_USER",
            ),
            exclude=("STARRED", "SUBSCRIBED", "ORG", "TEAM", "INSTALL"),
            search="list repositories authenticated user",
        )
        payload = backend._execute_slug(
            slug,
            "github",
            {"per_page": 30, "sort": "updated"},
            fallback_arguments={},
        )
        repos = _extract_repos(payload)
        emit({"ok": True, "repos": repos, "slug": slug})
        return 0
    except Exception as exc:
        code, detail = classify_error(exc, api_key)
        emit({"ok": False, "repos": [], "errorCode": code, "detail": detail})
        return 0


def cmd_run():
    api_key = os.environ.get("COMPOSIO_API_KEY", "").strip()
    raw_config = sys.stdin.readline()
    if not raw_config:
        emit({"type": "error", "errorCode": "invalid_input", "detail": "Missing run configuration."})
        return 1

    try:
        config = json.loads(raw_config)
    except ValueError:
        emit({"type": "error", "errorCode": "invalid_input", "detail": "Invalid run configuration."})
        return 1

    mode = config.get("mode", "live")
    owner = (config.get("owner") or "").strip()
    repo = (config.get("repo") or "").strip()
    recipient = (config.get("recipient") or "").strip()
    try:
        limit = int(config.get("limit", 5))
    except (TypeError, ValueError):
        limit = 5

    # In sample mode, provide clearly fictional defaults if the user hasn't
    # filled in their own project yet.
    if mode == "sample":
        owner = owner or "sample-company"
        repo = repo or "customer-app"
        recipient = recipient or "owner@example.com"

    apply_custom_teams(config.get("teams"), config.get("customRules"))

    try:
        if mode == "live":
            if not api_key:
                emit({"type": "error", "errorCode": "missing_key", "detail": "No Composio key saved yet."})
                return 0
            inner = triage.LiveBackend(api_key)
        else:
            inner = triage.SimulatedBackend()

        observer = ObservingBackend(inner, mode, api_key=api_key)

        captured = {"triaged": [], "subject": "", "body": ""}
        orig_format_summary = triage.format_summary

        def wrapped_format_summary(o, r, triaged_items):
            captured["triaged"] = list(triaged_items)
            body = orig_format_summary(o, r, triaged_items)
            captured["body"] = body
            return body

        triage.format_summary = wrapped_format_summary

        def decide():
            draft_info = observer.drafts[-1] if observer.drafts else {}
            subject = observer.last_draft_args.get(
                "subject", f"GitHub triage summary - {owner}/{repo}"
            )
            body = observer.last_draft_args.get("body", captured["body"])
            observer._trace(
                "gate",
                "Paused at human approval gate",
                "Instructions are not permissions — waiting for explicit human OK before GMAIL_SEND_EMAIL",
            )
            emit({
                "type": "gate_waiting",
                "mode": mode,
                "owner": owner,
                "repo": repo,
                "recipient": recipient,
                "subject": subject,
                "body": body,
                "draftId": draft_info.get("draft_id", ""),
                "triaged": captured["triaged"],
            })
            # Wait for explicit human decision from Electron.
            # Default on EOF, empty line, or invalid input is ALWAYS False (don't send).
            decision_line = sys.stdin.readline()
            if not decision_line:
                observer._trace("gate_result", "Gate decision: DENIED (default)", "Draft remains unsent in Gmail Drafts")
                return False
            try:
                decision_payload = json.loads(decision_line)
            except ValueError:
                observer._trace("gate_result", "Gate decision: DENIED (default)", "Draft remains unsent in Gmail Drafts")
                return False
            approved = decision_payload.get("decision") == "approve"
            if approved:
                edited_subject = decision_payload.get("subject")
                edited_body = decision_payload.get("body")
                if edited_subject or edited_body:
                    observer.edited_send = {
                        "subject": edited_subject,
                        "body": edited_body,
                    }
                observer._trace("gate_result", "Gate decision: APPROVED by human", "Proceeding to GMAIL_SEND_EMAIL")
                return True
            observer._trace("gate_result", "Gate decision: DENIED by human", "GMAIL_SEND_EMAIL not called; draft stays in Drafts")
            return False

        try:
            result, _log = triage.run_flow(
                observer,
                owner=owner,
                repo=repo,
                limit=limit,
                recipient=recipient,
                decide=decide,
            )
        finally:
            triage.format_summary = orig_format_summary

        draft = result.get("draft") or {}
        emit({
            "type": "complete",
            "mode": mode,
            "sent": bool(result.get("sent")),
            "triagedCount": len(result.get("triaged") or []),
            "draftId": draft.get("draft_id", ""),
            "recipient": recipient,
            "owner": owner,
            "repo": repo,
        })
        return 0
    except Exception as exc:
        code, detail = classify_error(exc, api_key)
        emit({"type": "error", "errorCode": code, "detail": detail})
        return 0


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    if action == "check":
        return cmd_check()
    if action == "list_repos":
        return cmd_list_repos()
    if action == "run":
        return cmd_run()
    emit({"type": "error", "errorCode": "invalid_input", "detail": "Unknown bridge command."})
    return 1


if __name__ == "__main__":
    sys.exit(main())
