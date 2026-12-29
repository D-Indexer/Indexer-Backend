"""Guardian. Never check out, import, build, or run PR files."""
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import tempfile

CONTEXT = "Guardian / malware"
IMAGE = "clamav/clamav:stable"
REVIEW = {
    "download and execute": rb"(?:curl|wget)\b[^\n]{0,500}\|\s*(?:sudo\s+)?(?:bash|sh|python|node)\b",
    "credential or wallet files": rb"\.ssh/id_|\.aws/credentials|wallet\.dat|Login Data|Local State|\.config/solana/id.json",
    "external collection endpoint": rb"discord(?:app)?\.com/api/webhooks|api\.telegram\.org/bot|webhook\.site|requestbin\.|pipedream\.net",
    "dynamic execution": rb"\beval\s*\(|new\s+Function\s*\(|powershell.*-enc\b|/dev/tcp/|child_process|shell\s*=\s*True",
    "obfuscation": rb"(?:\\x[0-9a-f]{2}){12}|_0x[a-f0-9]{5}|[\xe2]\x80[\xaa-\xae]|[a-z0-9+/]{800}",
    "package lifecycle": rb'"(?:preinstall|postinstall|install|prepare)"\s*:',
    "privileged workflow": rb"pull_request_target|secrets\.[a-z_]+|id-token:\s*write|contents:\s*write",
    "known campaign marker": rb"bun_environment\.js|setup_bun\.js|shai.hulud|xmrig|stratum\+tcp",
}
RULES = [(name, re.compile(rx, re.I)) for name, rx in REVIEW.items()]


def git(*args, data=None):
    return sp.check_output(["git", *args], input=data)


def rev(ref):
    return git("rev-parse", "--verify", ref).decode().strip()


def api(path, **params):
    cmd = ["gh", "api", "repos/" + os.environ["GITHUB_REPOSITORY"] + "/" + path]
    for key, value in params.items():
        cmd.extend(["-f", key + "=" + value])
    return json.loads(sp.check_output(cmd))


def status(sha, state, description):
    url = "https://github.com/{}/actions/runs/{}".format(os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_RUN_ID"])
    api("statuses/" + sha, state=state, context=CONTEXT, description=description, target_url=url)


def antivirus(directory):
    # A read-only mount contains only numbered blobs, never Git data or runner secrets.
    result = sp.run(["docker", "run", "--rm", "--network=none", "--cap-drop=ALL",
                     "--security-opt=no-new-privileges", "--memory=3g", "--pids-limit=128",
                     "--user", "65534:65534", "--read-only", "--tmpfs", "/tmp:rw,noexec,size=512m",
                     "-v", str(directory) + ":/samples:ro", "--entrypoint", "clamscan", IMAGE,
                     "--infected", "--no-summary", "--recursive", "--alert-exceeds-max",
                     "--max-filesize=100M", "--max-scansize=400M", "/samples"],
                    capture_output=True, timeout=420)
    hits = re.findall(rb"^/samples/(\d+): ([^\n]+) FOUND$", result.stdout, re.M)
    incomplete = result.returncode not in (0, 1) or (result.returncode == 1 and not hits)
    if incomplete:
        print("ClamAV failed:", result.returncode, repr(result.stdout[-400:]), repr(result.stderr[-400:]), flush=True)
    return hits, incomplete


def scan(base, head):
    changes = git("diff", "--raw", "--no-abbrev", "--no-renames", "-z", base, head).split(b"\0")
    warnings, infected = set(), set()
    total = 0
    with tempfile.TemporaryDirectory() as path:
        samples = Path(path)
        samples.chmod(0o755)
        names = {}
        for meta, name in zip(changes[::2], changes[1::2]):
            _, mode, old, new, _ = meta.split()
            label = ascii(os.fsdecode(name))[:180]
            if name.startswith((b".github/guardian/", b".github/workflows/guardian")):
                warnings.add("Guardian policy changed " + label)
            if mode == b"000000":
                continue
            if mode in (b"160000", b"120000"):
                warnings.add("submodule or symlink " + label)
                continue
            size = int(git("cat-file", "-s", new))
            total += size
            if size > 90_000_000 or total > 500_000_000 or len(names) >= 10000:
                warnings.add("scan limit " + label)
                continue
            content = git("cat-file", "blob", new)
            idx = str(len(names))
            names[idx] = label
            (samples / idx).write_bytes(content)
            (samples / idx).chmod(0o644)
            if content.startswith((b"MZ", b"\x7fELF", b"\x00asm", b"\xcf\xfa\xed\xfe")):
                warnings.add("executable " + label)
            if b"\0" not in content[:8192] and size < 10_000_000:
                prior = set()
                if old.strip(b"0") and int(git("cat-file", "-s", old)) < 10_000_000:
                    prior = set(git("cat-file", "blob", old).splitlines())
                for line in content.splitlines():
                    if line in prior:
                        continue
                    for rule, regex in RULES:
                        if regex.search(line):
                            warnings.add(rule + " " + label)
            elif size >= 10_000_000:
                warnings.add("large file " + label)
        if names:
            hits, failed = antivirus(samples)
            if failed:
                warnings.add("antivirus incomplete")
            for idx, sig in hits:
                finding = ascii(sig) + " " + names[idx.decode()]
                if re.search(rb"^(?:Heuristics|PUA|Unix\.Pua)|Eicar|Test[-.]Signature", sig, re.I):
                    warnings.add(finding)
                else:
                    infected.add(finding)
        print("Scanned", len(names), "files.", flush=True)
        for item in sorted(infected | warnings)[:60]:
            print("Finding:", item, flush=True)
    return infected, warnings


def check_pr(number):
    info = api(f"pulls/{int(number)}")
    if info["state"] != "open":
        return True
    head = info["head"]["sha"]
    print("PR", number, head, flush=True)
    status(head, "pending", "Scanning changed blobs")
    try:
        git("fetch", "-q", "origin", f"refs/pull/{int(number)}/head", info["base"]["sha"])
        if rev("FETCH_HEAD") != head:
            raise RuntimeError("PR updated during fetch")
        base = git("merge-base", info["base"]["sha"], head).decode().strip()
        malware, review = scan(base, head)
        state, message = ("failure", "Malware detected") if malware else (
            ("failure", "Manual review or rescan required") if review else ("success", "No indicators detected"))
        status(head, state, message)
        return state == "success"
    except Exception:
        status(head, "error", "Incomplete scan, retry Guardian")
        raise


def commit(tree, parents, message):
    args = []
    for parent in parents:
        args.extend(["-p", parent])
    return git("commit-tree", tree, *args, "-m", message).decode().strip()


def inverse(tip, bad):
    # Synthetic first-parent merge applies the inverse patch without a working tree.
    # Even if bad is a merge, preserve all unrelated later commits.
    parent = rev(bad + "^1")
    left = commit(rev(tip + "^{tree}"), [bad], "Guardian current tree")
    right = commit(rev(parent + "^{tree}"), [bad], "Guardian inverse")
    tree = git("merge-tree", "--write-tree", left, right).decode().strip()
    if tree == rev(tip + "^{tree}"):
        raise RuntimeError("Empty inverse, inspect manually")
    return commit(tree, [tip], "Guardian: revert malware detection in " + bad)


def protect(before, after):
    if not re.fullmatch("[0-9a-f]{40}", before) or not before.strip("0"):
        raise RuntimeError("No prior main revision")
    git("merge-base", "--is-ancestor", before, after)
    bad, warnings = scan(before, after)
    if not bad:
        if warnings:
            print("::warning::Guardian flagged changes for manual review. See findings above.")
        return not warnings
    commits = git("rev-list", "--first-parent", before + ".." + after).decode().split()
    if not commits or rev(commits[-1] + "^1") != before or len(commits) > 50:
        raise RuntimeError("Ambiguous history, manual containment required")
    git("fetch", "-q", "origin", "refs/heads/main")
    tip = rev("FETCH_HEAD")
    git("merge-base", "--is-ancestor", after, tip)
    result = tip
    for sha in commits:
        if len(commits) == 1 or scan(sha + "^1", sha)[0] & bad:
            result = inverse(result, sha)
    if result == tip or scan(before, result)[0]:
        raise RuntimeError("Cannot isolate malicious commit")
    restored, review = scan(tip, result)
    if restored or "antivirus incomplete" in review or any(x.startswith("scan limit") for x in review):
        raise RuntimeError("Could not verify the inverse")
    # Only fast-forward main. A competing push causes rejection.
    protected = os.getenv("GITHUB_REF_PROTECTED") == "true"
    if protected:
        if review:
            raise RuntimeError("Rollback needs review under branch protection")
        staging = "refs/heads/guardian/rollback-" + result
        git("push", "origin", result + ":" + staging)
        status(result, "success", "Scanned Guardian inverse commit")
    git("push", "origin", result + ":refs/heads/main")
    if protected:
        git("push", "--force-with-lease=" + staging + ":" + result, "origin", ":" + staging)
    print("Reverted. Investigate exposure and rotate affected credentials.", result, flush=True)
    return False


def run(event, payload):
    if event == "pull_request_target":
        return check_pr(payload["number"])
    if event == "push":
        return protect(payload["before"], payload["after"])
    success = True
    pages = sp.check_output(["gh", "api", "--paginate", "repos/" + os.environ["GITHUB_REPOSITORY"] +
                             "/pulls?state=open&per_page=100", "--jq", ".[].number"])
    for number in pages.split():
        try:
            if not check_pr(int(number)):
                success = False
        except Exception as exc:
            print("PR scan failed", int(number), type(exc).__name__)
            success = False
    return success


if __name__ == "__main__":
    sys.exit(0 if run(os.environ["GITHUB_EVENT_NAME"], json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())) else 1)
