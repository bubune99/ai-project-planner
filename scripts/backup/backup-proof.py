#!/usr/bin/env python3
"""Dump the planner database (read only) and prove the dump restores.
Usage: PG_BIN=<postgres 17 bin> backup-proof.py <env file> <out dir> [<dump made elsewhere>]
Every table is counted in the same snapshot the dump is taken from, then again in the restored copy."""
import datetime, hashlib, json, os, re, shutil, subprocess, sys, tempfile, urllib.parse
env_file, out = sys.argv[1:3]; given = sys.argv[3] if len(sys.argv) > 3 else None; B = os.environ["PG_BIN"]
line = next(l for l in open(env_file) if re.match(r"\s*(export\s+)?DATABASE_URL\s*=", l))
u = urllib.parse.urlparse(line.split("=", 1)[1].strip().strip("'\""))
remote = {**os.environ, "PGHOST": u.hostname.replace("-pooler", ""), "PGPORT": str(u.port or 5432), "PGUSER": urllib.parse.unquote(u.username), "PGPASSWORD": urllib.parse.unquote(u.password), "PGDATABASE": u.path.lstrip("/"), "PGSSLMODE": "require", "PGOPTIONS": "-c default_transaction_read_only=on"}
os.umask(0o077); os.makedirs(out, exist_ok=True)
TABLES = "select format('%I.%I', schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1"
class Psql:
    def __init__(s, env, *a): s.p = subprocess.Popen([f"{B}/psql", "-XqAt", "-v", "ON_ERROR_STOP=1", *a], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def ask(s, q):
        s.p.stdin.write(q + ";\n\\echo <<end>>\n"); s.p.stdin.flush(); r = []
        for l in s.p.stdout:
            if l.strip() == "<<end>>": return r
            r.append(l.rstrip("\n"))
        raise SystemExit("the database connection ended")
def counts(db):
    t = db.ask(TABLES); return dict(x.rsplit("|", 1) for x in db.ask(" union all ".join(f"select '{n}', count(*) from {n}" for n in t)))
OBJ = {"views": "select count(*) from pg_views where schemaname not in ('pg_catalog','information_schema')", "functions": "select count(*) from pg_proc p join pg_namespace n on n.oid=pronamespace where nspname='public'", "triggers": "select count(*) from pg_trigger where not tgisinternal", "indexes": "select count(*) from pg_indexes where schemaname not in ('pg_catalog','information_schema')", "constraints": "select count(*) from pg_constraint c join pg_namespace n on n.oid=connamespace where nspname='public'"}
db = Psql(remote); db.ask("begin isolation level repeatable read read only"); snap = db.ask("select pg_export_snapshot()")[0]
want = counts(db); wobj = {k: db.ask(q)[0] for k, q in OBJ.items()}
if given: f = given  # counted now, so rows added since that dump show as differences
else:
    f = os.path.join(out, f"planner-{datetime.date.today()}.dump"); tmp = f + ".part"
    subprocess.run([f"{B}/pg_dump", "--format=custom", "--no-owner", "--no-acl", f"--snapshot={snap}", f"--file={tmp}"], env=remote, check=True)
db.ask("rollback"); db.p.stdin.close()
if not given: os.replace(tmp, f)
d = tempfile.mkdtemp(prefix="pgproof-"); local = {k: v for k, v in os.environ.items() if not k.startswith("PG")} | {"PGHOST": d, "PGUSER": "proof", "PGDATABASE": "proof"}
try:
    subprocess.run([f"{B}/initdb", "-D", d + "/data", "-U", "proof", "--auth=trust", "-E", "UTF8", "--locale=C.UTF-8"], check=True, stdout=subprocess.DEVNULL)
    subprocess.run([f"{B}/pg_ctl", "-D", d + "/data", "-w", "-l", d + "/log", "-o", f"-k {d} -c listen_addresses=''", "start"], check=True, stdout=subprocess.DEVNULL)
    subprocess.run([f"{B}/createdb", "proof"], env=local, check=True)
    r = subprocess.run([f"{B}/pg_restore", "--no-owner", "--no-acl", "-j4", "-d", "proof", f], env=local, capture_output=True, text=True)
    lc = Psql(local); got = counts(lc); gobj = {k: lc.ask(q)[0] for k, q in OBJ.items()}
finally:
    subprocess.run([f"{B}/pg_ctl", "-D", d + "/data", "-m", "immediate", "stop"], stdout=subprocess.DEVNULL); shutil.rmtree(d, ignore_errors=True)
h = hashlib.sha256(open(f, "rb").read()).hexdigest(); open(f + ".sha256", "w").write(f"{h}  {os.path.basename(f)}\n")
diff = {t: (want.get(t), got.get(t)) for t in sorted(want.keys() | got.keys()) if want.get(t) != got.get(t)}
ok = not diff and wobj == gobj
rep = {"at": datetime.datetime.now().astimezone().isoformat(), "ok": ok, "bytes": os.path.getsize(f), "tables": len(want), "rows": sum(map(int, want.values())), "differences": diff, "objects": {"production": wobj, "restored": gobj}, "counts": got}
json.dump(rep, open(f + ".proof.json", "w"), indent=1)
print(json.dumps({k: v for k, v in rep.items() if k != "counts"}, indent=1)); print({t: got.get("public." + t) for t in ("projects", "project_steps", "documents", "mlp_why_decisions", "ideas")}); print("restore messages:", r.stderr[-900:] or "none")
sys.exit(0 if ok else 1)
