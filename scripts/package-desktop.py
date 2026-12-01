import json
from pathlib import Path
from subprocess import run
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


root = Path(__file__).resolve().parents[1]
manifest = json.loads((root / "soundbase-plugin.json").read_text(encoding="utf-8"))
package = json.loads((root / "package.json").read_text(encoding="utf-8"))
lock = json.loads((root / "package-lock.json").read_text(encoding="utf-8"))
if manifest["id"] != package["name"] or manifest["version"] != package["version"]:
    raise SystemExit("The name and version must match in the manifest and package.json.")

entrypoint = manifest["runtime"]["entrypoint"]
files = [root / "soundbase-plugin.json", root / entrypoint]
license_file = root / "LICENSE"
if manifest.get("license") and not license_file.is_file():
    raise SystemExit("The manifest declares a license. Add its LICENSE file before packaging.")
if license_file.is_file():
    files.append(license_file)
runtime_package = {
    key: package[key]
    for key in ("name", "version", "private", "description", "type", "main", "engines", "dependencies")
}
runtime_package["scripts"] = {"start": package["scripts"]["start"]}

logos = {
    (root / filename).resolve()
    for product in manifest["products"]
    for filename in product["manufacturer"].get("logo", {}).values()
}
files.extend(sorted(logos))
excluded_dependency_dirs = {"node_modules", "__tests__", "test", "tests", "fixtures"}
for location, metadata in lock["packages"].items():
    if not location or metadata.get("dev"):
        continue
    dependency = root / location
    installed = json.loads((dependency / "package.json").read_text(encoding="utf-8"))
    if installed["version"] != metadata["version"]:
        raise SystemExit(f"The installed version of {location} does not match package-lock.json.")
    files.extend(
        path for path in sorted(dependency.rglob("*"))
        if path.is_file()
        and not path.name.endswith(":Zone.Identifier")
        and excluded_dependency_dirs.isdisjoint(path.relative_to(dependency).parts[:-1])
    )

release = root / "release"
release.mkdir(exist_ok=True)
destination = release / f"{manifest['id']}-{manifest['version']}.zip"
with NamedTemporaryFile(dir=release, suffix=".tmp", delete=False) as temporary:
    staged = Path(temporary.name)
try:
    with TemporaryDirectory(prefix="atlas-plugin-build-") as build:
        output = Path(build) / "dist"
        run(
            ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.desktop.json", "--outDir", str(output)],
            cwd=root,
            check=True,
        )
        prefix = Path(manifest["id"])
        with ZipFile(staged, "w", ZIP_DEFLATED) as archive:
            archive.writestr((prefix / "package.json").as_posix(), json.dumps(runtime_package, indent=2) + "\n")
            for path in files:
                archive.write(path, (prefix / path.relative_to(root)).as_posix())
            for path in sorted(output.rglob("*.js")):
                archive.write(path, (prefix / path.relative_to(build)).as_posix())
    staged.chmod(0o644)
    staged.replace(destination)
finally:
    staged.unlink(missing_ok=True)
print(destination.relative_to(root))
