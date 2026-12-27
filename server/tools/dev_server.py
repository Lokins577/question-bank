from __future__ import annotations

import argparse
import io
import json
import os
import urllib.parse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SITES = {
    "web": ("web", 5500),
    "student": ("web", 5500),
    "teacher-web": ("teacher-web", 5501),
    "teacher": ("teacher-web", 5501),
    "bank-web": ("bank-web", 5502),
    "bank": ("bank-web", 5502),
}


class DevHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, api_base: str, **kwargs):
        self.api_base = api_base
        super().__init__(*args, **kwargs)

    def send_head(self):
        if urllib.parse.unquote(urllib.parse.urlsplit(self.path).path) == "/config.js":
            source = (Path(self.directory) / "config.js").read_bytes()
            config = json.dumps({"apiBase": self.api_base})
            body = source + f"\nwindow.BQ_CONFIG = Object.assign({{}}, window.BQ_CONFIG, {config});\n".encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return io.BytesIO(body)
        return super().send_head()

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def log_message(self, fmt: str, *args) -> None:
        print(f"[{Path(self.directory).name}] {fmt % args}", flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="三站本地静态服务，动态提供 config.js，不修改源码")
    parser.add_argument("--site", choices=sorted(SITES), default=os.environ.get("BQ_WEB_SITE", "web"))
    parser.add_argument("--port", type=int, default=os.environ.get("BQ_WEB_PORT"))
    parser.add_argument("--bind", default=os.environ.get("BQ_WEB_BIND", "127.0.0.1"))
    parser.add_argument("--api-base", default=os.environ.get("BQ_API_BASE", "http://127.0.0.1:8788"))
    args = parser.parse_args(argv)
    if args.site not in SITES:
        parser.error("BQ_WEB_SITE 必须是受支持的站点")
    try:
        api = urllib.parse.urlsplit(args.api_base)
        if (
            api.scheme not in ("http", "https") or not api.hostname or api.username is not None
            or api.password is not None or api.path not in ("", "/") or api.query or api.fragment
            or (api.scheme == "http" and api.hostname not in ("localhost", "127.0.0.1", "::1"))
        ):
            raise ValueError("apiBase 必须是 HTTPS origin 或本地回环 HTTP origin，不能包含凭据、路径、查询或片段")
        if api.port is not None and not 1 <= api.port <= 65535:
            raise ValueError("API 端口必须为 1 至 65535")
        directory, default_port = SITES[args.site]
        port = default_port if args.port is None else args.port
        if not 0 <= port <= 65535:
            raise ValueError("站点端口必须为 0 至 65535")
    except ValueError as error:
        parser.error(str(error))
    handler = partial(DevHandler, directory=str(ROOT / directory), api_base=args.api_base.rstrip("/"))
    with ThreadingHTTPServer((args.bind, port), handler) as server:
        print(f"{directory} dev server on http://{args.bind}:{server.server_port}  apiBase={args.api_base.rstrip('/')}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
