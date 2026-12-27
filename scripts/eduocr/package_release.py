"""Build the two release ZIPs from the verified Windows ZIP and a local CPU venv."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
UPSTREAM = "145926c1df1845d2dffd2a11d7c0ec3f1433a552"
MANIFEST = "release-manifest.json"


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def prepare_kit(work, kit, args):
    # Build from the recorded upstream revision only. Ignore files in the
    # developer's checkout, pre-existing EduOCR installation and OCR experiments.
    archive = work / "source.zip"
    # Match the pinned Windows byte hashes of the YAML and character table
    # regardless of the packaging machine's Git checkout configuration.
    subprocess.run(["git", "-C", args.repo, "-c", "core.autocrlf=true",
                    "archive", "--format=zip", "-o", archive,
                    UPSTREAM, "LICENSE", "openrec", "configs_bnu_zh/rec/eduocr/eduocr.yml",
                    "tools/utils/dict/chinese_cht_dict.txt"], check=True)
    with zipfile.ZipFile(archive) as source:
        source.extractall(work / "source")
    subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", HERE / "build.py",
                    "--repo", work / "source", "--weights", args.weights, "--out", kit], check=True)
    # Do not publish local environment metadata, scans, or test artifacts.
    forbidden = {".crt", ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp",
                 ".pdf", ".xlsx", ".csv", ".pyc", ".pdb", ".zip"}
    for item in kit.rglob("*"):
        if (item.is_symlink() or item.suffix.lower() in forbidden or
                item.name in {"__pycache__", ".git", "direct_url.json", ".venv"}):
            raise ValueError(f"Unexpected kit file: {item.relative_to(kit)}")


def pack(staging, target):
    base = read(staging / MANIFEST)
    node = staging / "runtime/node.exe"
    subprocess.run([node, HERE.parent / "desktop-zip.mjs", "write-manifest",
                    "--staging", staging, "--version", base["version"],
                    "--node-version", base["nodeVersion"], "--node-sha", base["nodeArchiveSha256"]],
                   check=True)
    full = read(staging / MANIFEST)
    common = {k: v for k, v in full["hashes"].items() if not k.startswith("EduOCR/")}
    if common != base["hashes"]:
        raise ValueError("Standard application files changed")
    entries = full["files"] + [MANIFEST]
    with zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED, compresslevel=5) as output:
        for name in entries:
            output.write(staging / name, name)
    with zipfile.ZipFile(target) as output:
        if output.namelist() != entries or json.loads(output.read(MANIFEST)) != full:
            raise ValueError("ZIP contents differ from the release manifest")
        for name, expected in full["hashes"].items():
            with output.open(name) as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    raise ValueError(f"Corrupt archive entry: {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, default=PROJECT / "release")
    parser.add_argument("--repo", type=Path, required=True, help="local BNU-Exam-HTR Git repository")
    parser.add_argument("--weights", type=Path, required=True, help="EduOCR Chinese best.pth")
    parser.add_argument("--out", type=Path, required=True, help="new directory for release assets")
    args = parser.parse_args()
    if args.out.exists():
        parser.error("--out must be a new directory")
    version = read(PROJECT / "package.json")["version"]
    verified = read(args.release / "last-verified.json")
    base = args.release / f"PaperGrader-win-x64-{version}.zip"
    if (verified["desktopVersion"] != version or verified["zipFileName"] != base.name
            or sha256(base) != verified["zipSha256"]):
        parser.error("Build and verify the matching base ZIP first")
    with tempfile.TemporaryDirectory(prefix="pg-rc-") as tmp:
        work = Path(tmp)
        staging = work / "app"
        with zipfile.ZipFile(base) as source:
            source.extractall(staging)
        if read(staging / MANIFEST)["version"] != version:
            raise ValueError("Mismatched base manifest")
        prepare_kit(work, staging / "EduOCR", args)
        full = work / (base.stem + "-EduOCR.zip")
        pack(staging, full)
        sums = {base.name: verified["zipSha256"], full.name: sha256(full)}
        args.out.mkdir(parents=True)
        for archive in (base, full):
            dest = args.out / archive.name
            shutil.copyfile(archive, dest)
            if sha256(dest) != sums[archive.name]:
                raise ValueError(f"Copy failed for {archive.name}")
        checks = "".join(f"{digest}  {name}\n" for name, digest in sums.items())
        (args.out / "SHA256SUMS.txt").write_text(checks, encoding="ascii", newline="\n")
        print(checks, end="")


if __name__ == "__main__":
    main()
