"""Validate everything F8 sent (and every event the fake service served) against contracts/schemas.
usage: uv run python validate_wire.py WIRE.jsonl CONTRACTS_DIR"""
import json, sys, re, collections
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
wire, cdir = sys.argv[1], sys.argv[2]
reg = Registry()
schemas = {}
import pathlib
for p in pathlib.Path(cdir, "schemas").glob("*.json"):
    d = json.loads(p.read_text()); schemas[p.name] = d
    reg = reg.with_resource(d["$id"], Resource.from_contents(d))
V = lambda n: Draft202012Validator(schemas[n], registry=reg)
ackv, evv, errv = V("ack.v1.json"), V("event.v1.json"), V("error.v1.json")
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
WL = {"find_clip_by_path","create_audio_track","set_track_name","create_audio_clip","set_warping","remove_existing_warp_markers","add_warp_marker","set_clip_color","set_clip_name","readback"}
rows = [json.loads(l) for l in open(wire) if l.strip()]
c = collections.Counter(); bad = []
served_seen = {}
for r in rows:
    svc = r["svc"]
    if r.get("kind") == "lom_exec":
        req = r["req"]; c["lom_exec"] += 1
        ops = req.get("ops", [])
        names = [o[0] for o in ops]
        refs_ok = True; made = set()
        for o in ops:
            if o[0] not in WL: bad.append((svc, "op not in whitelist", o[0]))
            if o[0] == "create_audio_track": made.add("$track")
            if o[0] == "create_audio_clip": made.add("$clip")
            for a in o[1:]:
                if isinstance(a, str) and a.startswith("$") and a not in made: bad.append((svc, "dangling ref", o[0], a))
            if o[0] in ("create_audio_clip", "find_clip_by_path"):
                p = o[-1] if o[0] == "find_clip_by_path" else o[3]
                if ".." in str(p).split("/"): bad.append((svc, "'..' path sent to Live", p))
        if req.get("mode") != "insert": bad.append((svc, "mode", req.get("mode")))
        if not isinstance(req.get("id"), str): bad.append((svc, "no id"))
        continue
    if r["method"] == "GET" and r["path"] == "/v1/events":
        c["poll"] += 1; q = r["query"]
        if q.get("role") not in ("inserter", "observer"): bad.append((svc, "role", q))
        if not UUID.match(q.get("instance", "")): bad.append((svc, "instance", q))
        if not re.fullmatch(r"\d+", q.get("after", "x")): bad.append((svc, "after", q))
        if not re.fullmatch(r"\d+(\.\d+)?", q.get("timeout", "x")): bad.append((svc, "timeout", q))
        if r["headers"]["origin"] is not None: bad.append((svc, "Origin header sent"))
        for e in r.get("served_events", []):
            key = (svc, e["seq"], json.dumps(e, sort_keys=True))
            if key in served_seen: continue
            served_seen[key] = 1
            errs = list(evv.iter_errors(e))
            c["event_valid" if not errs else "event_invalid"] += 1
            if errs: c[f"event_invalid:{svc}"] += 1
    elif r["method"] == "POST" and re.fullmatch(r"/v1/events/\d+/ack", r["path"]):
        b = r["body"]; c["ack"] += 1
        errs = [e.message for e in ackv.iter_errors(b)]
        if errs: bad.append((svc, "ack.v1 violation", r["path"], errs, b))
        else:
            c["ack_valid"] += 1; c["ack_status:" + b["status"]] += 1
        if r["headers"]["content-type"] != "application/json": bad.append((svc, "ack content-type"))
        if r["headers"]["origin"] is not None: bad.append((svc, "Origin header sent"))
        if b.get("status") == "failed" and not re.fullmatch(r"[A-Z][A-Z0-9_]+", b.get("error", {}).get("code", "")): bad.append((svc, "error code", b))
    elif r["path"] in ("/v1/health", "/v1/status"):
        c[r["path"]] += 1
    else:
        bad.append((svc, "unexpected request", r["method"], r["path"]))
print(json.dumps(dict(c), indent=1, sort_keys=True))
print("VIOLATIONS", len(bad))
for b in bad[:20]: print(" ", json.dumps(b)[:400])
inv = {k: v for k, v in c.items() if k.startswith("event_invalid:")}
print("invalid events served by service (deliberately malformed negative inputs):", inv)
