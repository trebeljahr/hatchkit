#!/usr/bin/python3 -I
"""Post one report section to the monitor. Installed as /usr/local/bin/hatchkit-publish-report
by `hatchkit alerts add-report`.

  hatchkit-publish-report <name> < report.json

stdin: {"title": "Dependencies",
        "needs": [{"what": "...", "detail": "...", "command": "...", "deadline": "...", "flags": ["..."]}],
        "info":  ["one line about what happened", ...]}

`needs` is the report's whole open list: each post replaces the last one and an empty
list clears it. Those items go under "Needs you" in the pooled mail. `info` lines never
cause a mail; they ride along with the next one under the report's title.

/etc/hatchkit-reports/<name>.json holds {"url": "https://<monitor>/report/<name>",
"token": "<the report's key>"}. The key writes this one report and reads nothing.

Prints one JSON line. Exit 0: accepted. 3: this report is not set up here. 1: failed.
"""
import datetime as dt
import json
import os
import pathlib
import re
import sys
import urllib.parse
import urllib.request

CONFIG_DIR = pathlib.Path(os.environ.get('HATCHKIT_REPORTS_DIR', '/etc/hatchkit-reports'))
LIMIT = 64 * 1024


def report_url(url, name):
    """The configured URL, accepted only as https://<monitor host>/report/<name>."""
    parts = urllib.parse.urlsplit(url if isinstance(url, str) else '')
    if parts.scheme != 'https' or not parts.hostname or url != f'https://{parts.hostname}/report/{name}':
        raise ValueError('Unexpected monitor destination')
    return url


def payload(body, now=None):
    if not isinstance(body, dict) or not isinstance(body.get('title'), str) or not body['title'].strip():
        raise ValueError('A report needs a title')
    needs, info = body.get('needs') or [], body.get('info') or []
    if not isinstance(needs, list) or not isinstance(info, list):
        raise ValueError('needs and info are lists')
    now = now or dt.datetime.now(dt.timezone.utc)
    data = json.dumps({'schema': 1, 'title': body['title'], 'generatedAt': now.isoformat(),
                       'needs': needs, 'info': info}).encode()
    if len(data) > LIMIT:
        raise ValueError('Report is too large')
    return data


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('Redirect refused')


def main(argv, stdin, opener=None):
    if len(argv) != 2 or not re.fullmatch(r'[a-z0-9-]{1,40}', argv[1]):
        raise ValueError('Usage: hatchkit-publish-report <name> < report.json')
    name = argv[1]
    try:
        cfg = json.loads((CONFIG_DIR / (name + '.json')).read_text())
    except FileNotFoundError:
        print(json.dumps({'ok': False, 'error': 'NotConfigured'}))
        return 3
    url = report_url(cfg.get('url'), name)
    if not re.fullmatch(r'[A-Za-z0-9_-]{43}', cfg.get('token', '')):
        raise ValueError('Invalid report credential')
    data = payload(json.loads(stdin.read(LIMIT * 2)))
    request = urllib.request.Request(url, data=data, method='POST', headers={
        'Authorization': 'Bearer ' + cfg['token'], 'Content-Type': 'application/json',
        # Cloudflare refuses urllib's default agent at the edge.
        'User-Agent': 'hatchkit-report-publisher/1.0'})
    opener = opener or urllib.request.build_opener(NoRedirect())
    with opener.open(request, timeout=20) as response:
        answer = json.loads(response.read(4096))
    if not answer.get('accepted'):
        raise ValueError('Report rejected')
    print(json.dumps({'ok': True, 'needs': answer.get('needs'), 'info': answer.get('info')}))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv, sys.stdin))
    except Exception as error:  # never the token, never the body
        print(json.dumps({'ok': False, 'error': type(error).__name__,
                          **({'httpStatus': error.code} if hasattr(error, 'code') else {})}))
        sys.exit(1)
