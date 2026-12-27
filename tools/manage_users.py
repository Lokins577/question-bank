from __future__ import annotations

import argparse
import getpass
import json
import os
import sqlite3
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from server.auth import AuthService, ROLES
from server.catalog import CatalogStore


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="离线建立账号，不提供开放注册或默认密码")
    parser.add_argument("action", choices=("create",))
    parser.add_argument("--data-dir", type=Path, default=os.environ.get("BQ_DATA_DIR") or ROOT / "server" / "data")
    parser.add_argument("--role", required=True, choices=sorted(ROLES))
    parser.add_argument("--student-no", required=True, help="学号或登录账号")
    parser.add_argument("--name", required=True)
    parser.add_argument("--class-name", default="")
    parser.add_argument("--password-stdin", action="store_true", help="从标准输入读取一行密码，不通过命令行传递密码")
    args = parser.parse_args(argv)
    try:
        if args.password_stdin:
            password = sys.stdin.readline(1024).removesuffix("\n").removesuffix("\r")
        else:
            if not sys.stdin.isatty():
                parser.error("非交互运行必须使用 --password-stdin")
            password = getpass.getpass("密码：")
            if password != getpass.getpass("再次输入密码："):
                raise ValueError("两次输入的密码不一致")
        os.umask(0o077)
        service = AuthService(CatalogStore(args.data_dir.expanduser().resolve()))
        user = service.create_user(
            {"studentNo": args.student_no, "name": args.name, "className": args.class_name, "password": password},
            args.role,
        )
    except ValueError as error:
        parser.exit(1, f"建立账号失败：{error}\n")
    except (EOFError, KeyboardInterrupt):
        parser.exit(1, "建立账号已取消\n")
    except (OSError, sqlite3.Error):
        parser.exit(1, "建立账号失败：无法访问账号数据库\n")
    print(json.dumps({"user": user}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
