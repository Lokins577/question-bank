from __future__ import annotations

import hmac
import ipaddress
import os
from pathlib import Path
import re
import sys


def main() -> None:
    value = os.environ.get("BQ_WORKER_KEY", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,}", value) or re.match(r"dev|change|replace|example", value, re.I):
        raise SystemExit("BQ_WORKER_KEY 必须是独立生成的至少 32 位随机密钥，禁止开发默认值或占位值")
    if os.environ.get("BQ_TEACHER_CODE"):
        raise SystemExit("生产禁止 BQ_TEACHER_CODE，请使用 Bearer 账号会话")
    if os.environ.get("BQ_BIND", "127.0.0.1") != "127.0.0.1":
        raise SystemExit("生产 BQ_BIND 必须是 127.0.0.1，由 Nginx 提供 HTTPS 回源")
    if not Path(os.environ.get("BQ_DATA_DIR", "")).is_absolute():
        raise SystemExit("BQ_DATA_DIR 必须是绝对路径")
    try:
        if not 1 <= int(os.environ.get("BQ_PORT", "8787")) <= 65535:
            raise ValueError()
    except ValueError:
        raise SystemExit("BQ_PORT 必须是 1–65535 的整数") from None

    os.environ["BQ_REQUIRE_WORKER_KEY"] = "1"
    os.environ["BQ_CORS_ORIGIN"] = ""
    os.environ["BQ_CORS_ORIGINS"] = ""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import app

    expected = os.environ["BQ_WORKER_KEY"].encode("utf-8")

    class GatewayHandler(app.Handler):
        def parse_request(self) -> bool:
            if not super().parse_request():
                return False
            keys = self.headers.get_all("X-Worker-Key", [])
            if len(keys) != 1 or not hmac.compare_digest(keys[0].encode("utf-8"), expected):
                self.close_connection = True
                self._send(401, {"error": "invalid worker key"})
                return False
            addresses = self.headers.get_all("X-Worker-Client-IP", [])
            try:
                if len(addresses) > 1:
                    raise ValueError()
                address = addresses[0] if addresses else self.client_address[0]
                if "%" in address:
                    raise ValueError()
                client_ip = str(ipaddress.ip_address(address))
            except ValueError:
                self.close_connection = True
                self._send(400, {"error": "invalid worker client IP"})
                return False
            del self.headers["X-Forwarded-For"]
            self.headers["X-Forwarded-For"] = client_ip
            return True

    app.Handler = GatewayHandler
    app.main()


if __name__ == "__main__":
    main()
