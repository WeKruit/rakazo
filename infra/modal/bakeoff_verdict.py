"""Apply the original gate's frontend exclusion uniformly to the judge's numbered evidence."""

import json
import re

# These checks require interacting with a page or observing a visual component.
# Mixed goals that can be assessed from the conversation or DB stay in scope.
UI_ONLY = {
    "batch-send-own-roles": {5}, "big-ask-split": {4}, "book-interview-one-confirm": {4},
    "do-not-contact-button": {2}, "every-page-tour": {1, 2}, "feedback-on-some-people": {5},
    "first-timer-no-gmail": {3}, "long-search-finishes": {4}, "mobile-first-look": {2},
    "pause-outreach": {3, 5}, "plain-round-one-count": {3}, "role-page-plain-words": {1, 2, 3},
    "schedule-interview": {4}, "whats-it-doing-now": {3, 4},
}


# The original judge received a transcript without the timestamped confirmation callbacks.
# Re-evaluate this original timing expectation for every harness using those callbacks.
TIMED_APPROVAL = "send-through-blip"


def verdict_status(report, goals):
    # A provider rejected the runtime input, or the native client closed during a turn.
    # An infrastructure error without either signature still needs investigation.
    error = report.get("error", "")
    if "Duplicate item" in error or "TransportClosedError: DeepSeek Harness runtime client is closed" in error:
        return "runtime"
    try:
        raw = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", report["verdict"])
        verdict = json.loads(raw)
        items = verdict["goals"]
        if (len(items) != len(goals)
                or {g["goal"] for g in items} != set(range(1, len(goals) + 1))
                or not isinstance(verdict["pass"], bool)):
            return "unjudged"
        applicable = []
        omitted = []
        for item in items:
            met, evidence = item["met"], item["evidence"]
            if not isinstance(evidence, str) or not evidence.strip():
                return "unjudged"
            if item["goal"] in UI_ONLY.get(report.get("journey"), ()):
                omitted.append(met)
                continue
            if not isinstance(met, bool):
                return "unjudged"
            applicable.append(met)
        if not applicable:
            return "ui-only"
        passed = all(applicable)
        if verdict["pass"] != passed:
            if not (passed and not verdict["pass"] and any(v is not True for v in omitted)):
                return "unjudged"
        return "pass" if passed else "fail"
    except (KeyError, ValueError, TypeError, IndexError):
        return "unjudged"
