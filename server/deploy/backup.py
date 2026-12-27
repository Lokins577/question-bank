from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3


PARTS = ("bq.sqlite3", "assets", "questions")


def files(root: Path) -> dict[str, str]:
    result = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("数据或备份目录不得包含符号链接")
        if path.is_file() and path != root / "manifest.json":
            with path.open("rb") as stream:
                result[path.relative_to(root).as_posix()] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def check_database(path: Path) -> None:
    connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise ValueError("SQLite 一致性检查失败")
    finally:
        connection.close()


def verify(backup: Path) -> None:
    if backup.is_symlink():
        raise ValueError("备份目录不得是符号链接")
    actual = files(backup)
    manifest = json.loads((backup / "manifest.json").read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or manifest.get("version") != 1 or manifest.get("sha256") != actual:
        raise ValueError("备份文件缺失或 SHA-256 不匹配")
    if not (backup / "bq.sqlite3").is_file():
        raise ValueError("备份缺少数据库")
    if any((backup / name).exists() for name in ("bq.sqlite3-wal", "bq.sqlite3-shm")):
        raise ValueError("备份不得混入运行时 WAL/SHM 文件")
    check_database(backup / "bq.sqlite3")


def prepare_destination(source: Path, destination: Path) -> None:
    if source.is_symlink() or destination.is_symlink():
        raise ValueError("源目录和目标目录不得是符号链接")
    source = source.resolve()
    destination = destination.resolve()
    if destination == source or source in destination.parents or destination in source.parents:
        raise ValueError("源目录与目标目录不得相互包含")
    destination.mkdir(parents=True, exist_ok=False, mode=0o700)


def snapshot(data: Path, backup: Path) -> None:
    if not (data / "bq.sqlite3").is_file():
        raise ValueError("数据目录缺少 bq.sqlite3")
    for name in PARTS:
        path = data / name
        if path.is_symlink() or (path.is_dir() and any(item.is_symlink() for item in path.rglob("*"))):
            raise ValueError("数据目录不得包含符号链接")
    prepare_destination(data, backup)
    source = sqlite3.connect((data / "bq.sqlite3").resolve().as_uri() + "?mode=ro", uri=True)
    target = sqlite3.connect(backup / "bq.sqlite3")
    try:
        source.backup(target)
        target.execute("PRAGMA journal_mode=DELETE")
    finally:
        target.close()
        source.close()
    for name in PARTS[1:]:
        if (data / name).exists():
            shutil.copytree(data / name, backup / name)
    manifest = {"version": 1, "sha256": files(backup)}
    (backup / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    verify(backup)


def restore(backup: Path, destination: Path) -> None:
    verify(backup)
    prepare_destination(backup, destination)
    for name in PARTS:
        source = backup / name
        if source.is_dir():
            shutil.copytree(source, destination / name)
        elif source.is_file():
            shutil.copy2(source, destination / name)
    connection = sqlite3.connect(destination / "bq.sqlite3")
    try:
        with connection:
            if connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").fetchone():
                connection.execute("DELETE FROM sessions")
    finally:
        connection.close()
    check_database(destination / "bq.sqlite3")


def main() -> None:
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="停写状态下备份或恢复 SQLite、题图与兼容 JSON 副本")
    parser.add_argument("action", choices=("snapshot", "verify", "restore"))
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", nargs="?", type=Path)
    parser.add_argument("--offline", action="store_true", help="确认已停止服务及全部数据写入者")
    args = parser.parse_args()
    if args.action != "verify" and (not args.offline or args.destination is None):
        parser.error("snapshot/restore 必须指定全新目标目录并使用 --offline 确认停写")
    if args.action == "verify" and args.destination is not None:
        parser.error("verify 只接受备份目录")
    try:
        if args.action == "snapshot":
            snapshot(args.source, args.destination)
        elif args.action == "restore":
            restore(args.source, args.destination)
        else:
            verify(args.source)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"操作失败：{error}\n")
    print(f"{args.action} 检查通过")


if __name__ == "__main__":
    main()
