#!/usr/bin/env python3
"""
Web search & fallback page scraper using headless Google Chrome via Playwright.
Usage:
  python3 src/scripts/web_search.py --search "query here" [--limit 14]
  python3 src/scripts/web_search.py --fetch "https://example.com/article"
"""
import argparse
import json
import sys
from playwright.sync_api import sync_playwright

CHROME_PATH = "/usr/bin/google-chrome"
UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def launch_browser(p):
    return p.chromium.launch(
        executable_path=CHROME_PATH,
        headless=True,
        args=["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    )


BLOCKED_RESOURCE_TYPES = {"image", "media", "font", "stylesheet"}


def new_light_page(ctx):
    page = ctx.new_page()
    page.route(
        "**/*",
        lambda route: route.abort()
        if route.request.resource_type in BLOCKED_RESOURCE_TYPES
        else route.continue_(),
    )
    return page


def search_web(query: str, limit: int = 14):
    with sync_playwright() as p:
        browser = launch_browser(p)
        try:
            ctx = browser.new_context(user_agent=UA, locale="en-US")
            page = new_light_page(ctx)
            url = f"https://duckduckgo.com/?q={query}&ia=web"
            page.goto(url, wait_until="domcontentloaded", timeout=20000)
            page.wait_for_timeout(2500)
            items = page.eval_on_selector_all(
                'a[data-testid="result-title-a"]',
                "els => els.map(e => ({ title: (e.innerText || '').trim(), url: e.href }))",
            )
            return items[:limit]
        finally:
            browser.close()


def fetch_page(target_url: str):
    with sync_playwright() as p:
        browser = launch_browser(p)
        try:
            ctx = browser.new_context(user_agent=UA, locale="en-US")
            page = new_light_page(ctx)
            page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
            page.wait_for_timeout(1500)
            html = page.content()
            return {"url": page.url, "html": html}
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--search", type=str)
    parser.add_argument("--limit", type=int, default=14)
    parser.add_argument("--fetch", type=str)
    args = parser.parse_args()

    if args.search:
        from urllib.parse import quote_plus
        results = search_web(quote_plus(args.search), args.limit)
        print(json.dumps({"results": results}, ensure_ascii=False))
    elif args.fetch:
        data = fetch_page(args.fetch)
        print(json.dumps(data, ensure_ascii=False))
    else:
        parser.print_help()
        sys.exit(1)


if __name__ == "__main__":
    main()
