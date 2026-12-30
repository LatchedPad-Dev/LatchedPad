"""Runs the proofs with Halmos, several at a time.
   python run.py <work dir> [--only regex] [--jobs 5] [--timeout s] [--expect-fail] [--trace]
check_ functions must pass; reach_ functions must fail (their counterexample is a call that works)."""
import argparse, concurrent.futures as cf, json, os, re, subprocess, sys, time
ap = argparse.ArgumentParser()
ap.add_argument("work"); ap.add_argument("--only", default=""); ap.add_argument("--jobs", type=int, default=4)
ap.add_argument("--timeout", type=int, default=2400); ap.add_argument("--trace", action="store_true"); ap.add_argument("--quiet", action="store_true")
A = ap.parse_args()
W = os.path.abspath(A.work).replace("\\", "/")
PY = f"{os.environ.get('HALMOS_VENV', W + '/venv')}/Scripts/python.exe"
# Halmos starts with `forge build`; build.mjs has already written the same files, so that one command is skipped
BOOT = ("import subprocess,sys;r=subprocess.run\n"
        "subprocess.run=lambda c,*a,**k: subprocess.CompletedProcess(c,0) if c[0]=='forge' else r(c,*a,**k)\n"
        "import z3;z3.z3.AstRef.__deepcopy__=lambda s,memo=None:s\n" # solver terms never change: no need to copy them (40% of the time)
        "from halmos.__main__ import main;sys.exit(main())")
# Halmos 0.3.3 declares the SHA-256 precompile's input in bytes where its solver wants bits, so any contract that uses
# sha256 stops with a sort error. This corrects that one line in the copy installed in the venv.
SEVM = f"{os.path.dirname(os.path.dirname(PY))}/Lib/site-packages/halmos/sevm.py"
src = open(SEVM, encoding="utf-8").read()
old, new = 'f"f_sha256_{arg_size}", BitVecSorts[arg_size], BitVecSort256', 'f"f_sha256_{arg_size}", BitVecSorts[arg_size * 8], BitVecSort256'
if new not in src:
    assert src.count(old) == 1, "not Halmos 0.3.3: check its sha256 handling"
    open(SEVM, "w", encoding="utf-8").write(src.replace(old, new)); print("corrected Halmos's sha256 input size")
def tests():
    for f in ("Steps", "Birth", "Signatures", "Leaf", "Freeze", "Count"):
        p = f"{W}/out/{f}.sol/{f}.json"
        if os.path.exists(p):
            for sig in json.load(open(p))["methodIdentifiers"]:
                if re.match(r"check_" if f == "Count" else r"(check|reach)_", sig): yield f, sig
def one(t):
    r = go(*t)
    if r[2] == "FAIL" and r[3] == "PASS" and os.path.exists(f"{W}/out/{t[0]}.sol/{t[0]}Named.json"):
        r = r[:6] + (go(t[0] + "Named", t[1])[6] or ["unnamed"], r[7])
    return r
def go(c, sig):
    name = sig.split("(")[0]; t0 = time.time()
    env = dict(os.environ, PATH=os.path.dirname(PY) + os.pathsep + os.environ["PATH"], PYTHONIOENCODING="utf-8", PYTHONUTF8="1", COLUMNS="200", Z3DEBUG="0", TEMP=f"{W}/tmp", TMP=f"{W}/tmp") # the solver files are large: keep them in the work folder
    cmd = [PY, "-c", BOOT, "--root", W, "--contract", c, "--match-test", "^" + re.escape(sig) + "$", "--loop", "4", "--solver", "yices",
           "--solver-timeout-assertion", "0", "--solver-threads", "1", "--no-status", "--statistics", "--early-exit"] + (["-vvv"] if A.trace else [])
    pr = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try: o = pr.communicate(timeout=A.timeout)[0].decode("utf-8", "replace")
    except subprocess.TimeoutExpired: # the venv's python.exe starts a second process: stop both
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pr.pid)], capture_output=True); o = "TIMEOUT " + pr.communicate()[0].decode("utf-8", "replace")
    o = re.sub(r"\x1b\[[0-9;]*m", "", o)
    broke = sorted(set(re.findall(r"halmos_([A-Z]+\d?[A-Z0-9]*_\w+?)_uint8_", o)))
    m = re.search(r"\[(PASS|FAIL|ERROR|TIMEOUT)\].*?\(paths: (\d+)", o)
    res = m.group(1) if m else "NONE"
    warn = [w for w in re.findall(r"WARNING\s+(.*)", o) if "Counterexample" not in w]
    if res == "PASS" and warn: res = "INCOMPLETE"
    want = "FAIL" if name.startswith("reach_") else "PASS"
    open(f"{W}/logs/{c}.{name}.log", "w", encoding="utf-8").write(o)
    return c, name, res, want, m.group(2) if m else "?", time.time() - t0, broke, warn
os.makedirs(f"{W}/logs", exist_ok=True); os.makedirs(f"{W}/tmp", exist_ok=True)
bad = 0; n = 0; t0 = time.time()
todo = [t for t in tests() if re.search(A.only, f"{t[0]}.{t[1]}")]
todo.sort(key=lambda t: not re.search(r"check_execute.*_(buy|exit|sell|swap|locks|rest)", t[1])) # the long ones first
with cf.ThreadPoolExecutor(A.jobs) as ex:
    for c, name, res, want, paths, dt, broke, warn in (f.result() for f in cf.as_completed([ex.submit(one, t) for t in todo])):
        n += 1; ok = res == want and not (want == "FAIL" and broke); bad += not ok
        if not ok or not A.quiet: print(f"{'ok ' if ok else 'BAD'} {c}.{name:34} {res:10} {paths:>6} paths {dt:6.0f} s  {' '.join(broke)} {'; '.join(warn)[:160] if not ok else ''}", flush=True)
print(f"{n - bad} of {n} as expected, {time.time() - t0:.0f} s"); sys.exit(1 if bad else 0)
