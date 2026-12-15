import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


ACTION = re.compile(r"action-[0-9a-f]{24}\.json\.(?:zst|gz)\Z")
CACHE = Path(".spec-cache/formal")


def info(file):
    if file.is_symlink() or not file.is_file():
        raise ValueError(f"Expected a regular action receipt: {file}")
    with file.open("rb") as contents:
        return {"bytes": file.stat().st_size, "sha256": hashlib.file_digest(contents, "sha256").hexdigest()}


def identity(shard_index=2, shard_count=2):
    source = os.environ["GITHUB_SHA"]
    if subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != source:
        raise ValueError("This checkout does not match the workflow source")
    assignment = subprocess.check_output(
        ["node", "scripts/precompute-formal-shard.ts", str(shard_index), str(shard_count), "--list"],
        text=True,
    )
    return {"source": source, "run": os.environ["GITHUB_RUN_ID"], "attempt": os.environ["GITHUB_RUN_ATTEMPT"], "assignment": json.loads(assignment)}


def stage(destination, before, shard_index=2, shard_count=2):
    baseline = set(before.read_text().splitlines()) if before else set()
    raw = destination / "raw"
    raw.mkdir(parents=True)
    actions = {}
    for file in sorted(CACHE.iterdir()):
        if ACTION.fullmatch(file.name) and file.name not in baseline:
            actions[file.name] = info(file)
            shutil.copyfile(file, raw / file.name)
    if (not actions and before is None) or any(meta["bytes"] <= 0 for meta in actions.values()):
        raise ValueError("Generation produced no usable formal receipts")
    if not actions:
        raw.rmdir()
    (destination / "manifest.json").write_text(json.dumps({**identity(shard_index, shard_count), "actions": actions}, indent=2) + "\n")
    print(f"Published {len(actions)} formal receipts ({sum(meta['bytes'] for meta in actions.values())} bytes)")


def restore(source, shard_index=2, shard_count=2):
    manifest_path = source / "manifest.json"
    raw = source / "raw"
    if manifest_path.is_symlink() or not manifest_path.is_file() or raw.is_symlink():
        raise ValueError("Unexpected formal shard bundle")
    manifest = json.loads(manifest_path.read_text())
    if any(manifest.get(key) != value for key, value in identity(shard_index, shard_count).items()):
        raise ValueError("Formal shard source, run, attempt or model assignment differs")
    actions = manifest["actions"]
    expected_files = {"manifest.json", "raw"} if actions else {"manifest.json"}
    if not isinstance(actions, dict) or {item.name for item in source.iterdir()} != expected_files:
        raise ValueError("Formal shard action manifest differs from its bundle")
    if actions and {item.name for item in raw.iterdir()} != set(actions):
        raise ValueError("Formal shard action manifest differs from its bundle")
    missing = []
    for name, expected in actions.items():
        if not ACTION.fullmatch(name) or expected["bytes"] <= 0 or info(raw / name) != expected:
            raise ValueError(f"Formal receipt integrity mismatch: {name}")
        local = CACHE / name
        if local.exists() or local.is_symlink():
            if info(local) != expected:
                raise ValueError(f"Local formal receipt differs from the generation shard: {name}")
        else:
            missing.append(name)
    CACHE.mkdir(parents=True, exist_ok=True)
    for name in missing:
        pending = CACHE / f"{name}.incoming"
        shutil.copyfile(raw / name, pending)
        pending.replace(CACHE / name)
    print(f"Verified {len(actions)} current-attempt shard {shard_index}/{shard_count} receipts and imported {len(missing)} new ones")


USAGE = "Usage: formal-shard-artifacts.py [--shard INDEX COUNT] (stage DESTINATION [BEFORE] | restore SOURCE)"


def parse_args(argv):
    args = list(argv)
    shard_index, shard_count = 2, 2
    if "--shard" in args:
        idx = args.index("--shard")
        try:
            shard_index = int(args[idx + 1])
            shard_count = int(args[idx + 2])
        except (IndexError, ValueError):
            raise ValueError(USAGE) from None
        del args[idx : idx + 3]
    # A shard outside 1..COUNT names no assignment the generator produced,
    # and extra or missing operands were silently ignored or crashed with
    # IndexError instead of saying what was expected.
    if not 1 <= shard_index <= shard_count:
        raise ValueError(USAGE)
    if args[:1] == ["stage"] and len(args) in (2, 3):
        return ("stage", Path(args[1]), Path(args[2]) if len(args) == 3 else None, shard_index, shard_count)
    if args[:1] == ["restore"] and len(args) == 2:
        return ("restore", Path(args[1]), None, shard_index, shard_count)
    raise ValueError(USAGE)


if __name__ == "__main__":
    command, target, before, shard_index, shard_count = parse_args(sys.argv[1:])
    if command == "stage":
        stage(target, before, shard_index, shard_count)
    else:
        restore(target, shard_index, shard_count)
