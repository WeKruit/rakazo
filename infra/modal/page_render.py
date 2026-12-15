"""Reads a public web page the way a browser shows it, for pages whose text a script builds.

Runs in its own Modal container with no product credentials and no volume: a page's scripts run
here, never next to the product's data. Each request opens a fresh browser context; requests to
non-public addresses are refused. The caller (the web page reader in packages/adapters) sends the
shared token from the page-render Secret in the request body.
"""

import hmac
import ipaddress
import os
import socket
from urllib.parse import urlsplit

LOAD_TIMEOUT_MS = 25_000
SETTLE_TIMEOUT_MS = 8_000
STABLE_TIMEOUT_MS = 6_000
MIN_TEXT_CHARS = 100
MAX_CHARS = 50_000


def public_host(host):
    """True when every address the host resolves to is a public one."""
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except OSError:
        return False
    return bool(addresses) and all(ipaddress.ip_address(address.split("%")[0]).is_global for address in addresses)


def allowed(url):
    parts = urlsplit(url)
    if parts.scheme in ("data", "blob", "about"):
        return True
    return parts.scheme in ("http", "https") and bool(parts.hostname) and public_host(parts.hostname)


def authorized(given):
    token = os.environ.get("RAKAZO_PAGE_RENDER_TOKEN", "")
    return bool(token) and hmac.compare_digest(given.encode(), token.encode())


def shown(frame):
    """A frame a reader sees on the page, not a hidden tracking or helper frame."""
    try:
        box = frame.frame_element().bounding_box()
    except Exception:
        return False
    return bool(box) and box["width"] >= 100 and box["height"] >= 100


def site(host):
    return ".".join((host or "").lower().split(".")[-2:])


def page_links(page, frames):
    """The page's links on its own site and every link inside an embedded frame, once each."""
    own = site(urlsplit(page.url).hostname)
    seen, rows = set(), []
    for frame in frames:
        try:
            anchors = frame.evaluate(
                "() => [...document.querySelectorAll('a[href]')].map(a => [a.innerText.trim().replace(/\\s+/g, ' '), a.href])"
            )
        except Exception:
            continue
        for label, href in anchors:
            parts = urlsplit(href)
            if parts.scheme not in ("http", "https") or href in seen:
                continue
            if frame == page.main_frame and site(parts.hostname) != own:
                continue
            seen.add(href)
            rows.append(f"- {label[:80] or href}: {href}")
    return rows


def settled_text_length(page, limit_ms=STABLE_TIMEOUT_MS, step_ms=500):
    last, steady = -1, 0
    for _ in range(limit_ms // step_ms):
        try:
            length = page.evaluate("() => document.body ? document.body.innerText.length : 0")
        except Exception:
            return last
        steady = steady + 1 if length == last and length > 0 else 0
        if steady >= 2:
            return length
        last = length
        page.wait_for_timeout(step_ms)
    return last


def render(url, max_chars):
    """The page's title and visible text, with the text of each embedded frame after it."""
    from playwright.sync_api import sync_playwright

    if not allowed(url):
        raise ValueError("Only public http(s) pages can be read.")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            context = browser.new_context(service_workers="block")
            context.route("**/*", lambda route: route.continue_() if allowed(route.request.url) else route.abort())
            page = context.new_page()
            response = page.goto(url, wait_until="load", timeout=LOAD_TIMEOUT_MS)
            # A refusal (Notion answers repeated reads from one address with 429) is an error, so the
            # caller's next reader takes the page.
            if response is not None and response.status >= 400:
                raise ValueError(f"The site answered HTTP {response.status}.")
            try:
                page.wait_for_load_state("networkidle", timeout=SETTLE_TIMEOUT_MS)
            except Exception:
                pass  # A page that keeps polling is read as it stands.
            # Some pages fill in their text after the network quiets (stage 12-15: a Notion page read
            # once as its embedded video only): wait until the text stops growing. A page that still
            # shows next to nothing is an error too.
            if settled_text_length(page) < MIN_TEXT_CHARS:
                raise ValueError("The page showed no text.")
            # An embedded frame (a hosted job board) comes first: it is usually what the page is for,
            # and the page's own navigation and footer would otherwise fill the limit.
            frames = [frame for frame in page.frames if frame != page.main_frame and shown(frame)] + [page.main_frame]
            parts = []
            for frame in frames:
                try:
                    text = frame.evaluate("() => document.body ? document.body.innerText : ''").strip()
                except Exception:
                    continue
                if text:
                    parts.append(text if frame == page.main_frame else f"[Embedded frame {frame.url}]\n{text}")
            text = "\n\n".join(parts)
            limit = min(max_chars, MAX_CHARS)
            # Where the page leads (each job, the next page, a team's list): a reader follows these, and
            # innerText drops them (prod 12-15: a careers page showed 10 of 384 jobs, its team pages
            # and job links unreachable).
            links = page_links(page, frames)
            listed = "\n\nLinks on this page:\n" + "\n".join(links) if links else ""
            listed = listed[: limit // 3]
            return {"url": page.url, "title": page.title(), "text": text[: limit - len(listed)] + listed}
        finally:
            browser.close()
