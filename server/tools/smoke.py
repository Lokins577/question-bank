from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="在临时目录运行新版 HTTP 测试，不连接外部服务、不写真实数据")
    parser.add_argument("--quiet", action="store_true", help="仅输出测试汇总")
    args = parser.parse_args(argv)
    env = {name: value for name, value in os.environ.items() if not name.startswith("BQ_")}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    try:
        with tempfile.TemporaryDirectory(prefix="bioquest-smoke-") as directory:
            env.update({"TMPDIR": directory, "TEMP": directory, "TMP": directory})
            print("运行隔离 HTTP 测试：临时数据库、测试账号、回环服务；忽略外部 BQ_* 配置。", flush=True)
            result = subprocess.run(
                [sys.executable, "-B", "-m", "unittest", "discover", "-s", str(ROOT / "server" / "tests"),
                 "-p", "test_http.py", "-q" if args.quiet else "-v"],
                cwd=directory, env=env,
            )
            return result.returncode
    except KeyboardInterrupt:
        return 130
    except OSError:
        print("隔离 HTTP 测试启动失败", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
