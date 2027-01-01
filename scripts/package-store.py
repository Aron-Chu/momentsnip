"""Package the validated store build. --out=<folder> writes the ZIP there instead of dist.
Run with Python 3.10+ after npm run build:store."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(next((a[6:] for a in sys.argv[1:] if a.startswith("--out=")), ROOT / "dist"))
FOLDER = ROOT / "dist" / "store"
FILES = frozenset("""
LICENSE NOTICE THIRD-PARTY-NOTICES.txt _locales/en/messages.json
content/boot.js content/engine.js content/picker.js
icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png
manifest.json offscreen/offscreen.html offscreen/offscreen.js
popup/popup.css popup/popup.html popup/popup.js
popup/bar.css popup/bar.webp popup/bar-picture.txt
popup/queue.css popup/queue.html popup/queue.js sw.js
""".split())


def collect(folder):
    if folder.is_symlink() or folder.resolve() != folder:
        raise ValueError("Expected a real build directory")
    entries = {}
    for path in sorted(folder.rglob("*")):
        if path.is_symlink() or path.resolve() != path:
            raise ValueError(f"Unexpected link {path.name}")
        if path.is_dir():
            continue
        name = path.relative_to(folder).as_posix()
        if not path.is_file() or name not in FILES:
            raise ValueError(f"Unexpected package input {name}")
        entries[name] = path.read_bytes()
    if entries.keys() != FILES:
        raise ValueError(f"Missing package inputs {sorted(FILES - entries.keys())}")
    return entries


def main():
    entries = collect(FOLDER)
    manifest = json.loads(entries["manifest.json"])
    version = json.loads((ROOT / "package.json").read_bytes())["version"]
    if manifest.get("version") != version:
        raise ValueError("The version differs from package.json")
    if any(k in manifest for k in ("update_url", "host_permissions")):
        raise ValueError("Pre-granted access cannot ship")
    if manifest.get("name") != "__MSG_extName__":
        raise ValueError("The folder holds another build")
    # Stored bytes keep the ZIP reproducible across zlib versions and platforms.
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as output:
        for name in sorted(entries):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            output.writestr(info, entries[name])
    # Validate the very bytes in the archive before replacing the previous output.
    with tempfile.TemporaryDirectory() as temp, zipfile.ZipFile(buf) as check:
        if check.namelist() != sorted(FILES) or check.testzip() is not None:
            raise ValueError("Bad list or CRC in the ZIP")
        check.extractall(temp)
        if collect(Path(temp).resolve()) != entries:
            raise ValueError("Archive contents changed")
        for script in ("size-budget", "validate-package"):
            subprocess.run(["node", f"scripts/{script}.mjs", f"--dir={temp}"], cwd=ROOT, check=True)
    OUT.mkdir(parents=True, exist_ok=True)
    archive = OUT / f"Momentsnip-{version}.zip"
    data = buf.getvalue()
    digest = hashlib.sha256(data).hexdigest()
    archive.write_bytes(data)
    checksum = f"{digest}  {archive.name}"
    archive.with_suffix(".zip.sha256").write_bytes((checksum + "\n").encode("ascii"))
    print(checksum)


if __name__ == "__main__":
    main()
