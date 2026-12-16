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
        # The cache directory is restored from actions/cache, so a stale
        # .incoming entry can be a link: copying onto it would write the
        # receipt through the link and then rename the link itself into
        # place as the receipt. Drop whatever is there and create the
        # pending file exclusively, so the bytes land in a regular file
        # inside the cache, like every other receipt this script trusts.
        pending.unlink(missing_ok=True)
        with (raw / name).open("rb") as source, os.fdopen(
            os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644), "wb"
        ) as target:
            shutil.copyfileobj(source, target)
        pending.replace(CACHE / name)
    print(f"Verified {len(actions)} current-attempt shard {shard_index}/{shard_count} receipts and imported {len(missing)} new ones")


args = sys.argv[1:]
shard_index, shard_count = 2, 2
if "--shard" in args:
    idx = args.index("--shard")
    shard_index = int(args[idx + 1])
    shard_count = int(args[idx + 2])
    del args[idx : idx + 3]

if args[0] == "stage":
    stage(Path(args[1]), Path(args[2]) if len(args) > 2 else None, shard_index, shard_count)
elif args[0] == "restore":
    restore(Path(args[1]), shard_index, shard_count)
else:
    raise ValueError("Expected stage or restore")
