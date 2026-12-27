"""Assemble the optional Windows CPU add-on from an isolated local venv. No downloads."""
import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import platform
import shutil
import sys
import sysconfig

HERE = Path(__file__).resolve().parent
WEIGHT = "403e2038e055c9abead0c83b6672420da4cd6c6ff7b23df3beb5c70f54ff9dca"
CONFIG = "configs_bnu_zh/rec/eduocr/eduocr.yml"
DICT = "tools/utils/dict/chinese_cht_dict.txt"


def verify(path, sha256):
    with path.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != sha256:
            raise ValueError(f"Unexpected file (version or integrity mismatch): {path.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True, help="local BNU-Exam-HTR checkout")
    parser.add_argument("--weights", type=Path, required=True, help="Chinese EduOCR best.pth")
    parser.add_argument("--out", type=Path, default=HERE.parents[1] / "EduOCR")
    args = parser.parse_args()
    if (sys.platform != "win32" or platform.machine() != "AMD64"
            or sys.version_info[:2] != (3, 12) or sys.prefix == sys.base_prefix):
        parser.error("Use an isolated Windows x64 CPython 3.12 venv with CPU packages.")
    verify(args.weights, WEIGHT)
    verify(args.repo / CONFIG, "ee2e326a40ce5b673a8bb7ecc430e935c408acb7027c3cbe0ef219b2c7004fde")
    verify(args.repo / DICT, "754a9e1313642e13d3f7f6619daba7c17a20ba925f018f1be058c984bc4eb2ab")
    # Only install distributions named in the pinned list. Copy their installed
    # wheel contents, never a venv, a user profile or an experiment directory.
    site = Path(sysconfig.get_path("purelib")).resolve()
    site.relative_to(Path(sys.prefix).resolve())
    distros = {}
    for line in (HERE / "requirements.txt").read_text(encoding="utf-8").splitlines():
        name, version = line.split("==")
        dist = importlib.metadata.distribution(name)
        if dist.version != version or not dist.files:
            raise ValueError(f"Expected {line}, found {dist.version}")
        distros[name] = dist
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    base = Path(sys.base_prefix)
    for name in ("python.exe", "python312.dll", "python3.dll", "LICENSE.txt",
                 "vcruntime140.dll", "vcruntime140_1.dll"):
        shutil.copyfile(base / name, out / name)
    skip = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pdb", "test", "tests", "tkinter",
                                  "tcl*", "tk8*", "*_tkinter*", "ensurepip", "idlelib", "site-packages")
    for name in ("Lib", "DLLs"):
        shutil.copytree(base / name, out / name, ignore=skip)
    (out / "python312._pth").write_text(".\nDLLs\nLib\nLib\\site-packages\nBNU-Exam-HTR\n", encoding="ascii")
    for name, dist in distros.items():
        print("Copying", name, dist.version, flush=True)
        for relative in dist.files:
            if (relative.is_absolute() or {"..", "__pycache__", "tests", "include"} & set(relative.parts)
                    or relative.suffix.lower() in {".pyc", ".pth", ".lib", ".pdb", ".sh"}
                    or relative.name in {"direct_url.json", "RECORD"}):
                continue
            src = (site / relative).resolve()
            src.relative_to(site)
            dest = out / "Lib" / "site-packages" / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
    upstream = out / "BNU-Exam-HTR"
    for name in (CONFIG, DICT, "LICENSE"):
        dest = upstream / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(args.repo / name, dest)
    for source in (args.repo / "openrec").rglob("*.py"):
        dest = upstream / source.relative_to(args.repo)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
    shutil.copyfile(args.weights, out / "best.pth")
    shutil.copyfile(HERE / "worker.py", out / "worker.py")
    shutil.copyfile(HERE / "locate.py", out / "locate.py")
    shutil.copyfile(HERE / "requirements.txt", out / "requirements.txt")
    shutil.copyfile(HERE / "NOTICE.md", out / "NOTICE.md")
    (out / "pack.json").write_text(json.dumps({
        "protocol": 2, "model": "EduOCR-zh", "sha256": WEIGHT,
        "source": "https://github.com/BNU-ERC-ITEA/BNU-Exam-HTR",
        "python": platform.python_version()
    }, indent=2) + "\n", encoding="utf-8")
    print("Installed in", out)


if __name__ == "__main__":
    main()
