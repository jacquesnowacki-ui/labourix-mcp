#!/usr/bin/env python3
"""Build src/routes.json from labourix-api controllers: method, path, params, body fields.
Usage: python3 scripts/extract-routes.py <path-to-labourix-api> > src/routes.json"""
import json, os, re, sys

root = os.path.join(sys.argv[1], "src/main/java")
BLOCKED = ("/auth/", "/desktop/v1/auth/", "/portal/", "/trackers/", "/public/", "/api/public/",
           "/docs/", "/swagger-ui/", "/v3/api-docs/", "/actuator/", "/desktop/v1/")
MAP = re.compile(r'@(Get|Post|Put|Patch|Delete)Mapping\s*(\(([^)]*)\))?')
CLASS_MAP = re.compile(r'@RequestMapping\(\s*(?:value\s*=\s*|path\s*=\s*)?"([^"]*)"')

sources = {}
for d, _, files in os.walk(root):
    for f in files:
        if f.endswith(".java"):
            p = os.path.join(d, f)
            sources[p] = open(p, encoding="utf-8").read()

def dto_fields(type_name):
    simple = type_name.split(".")[-1].split("<")[0]
    for src in sources.values():
        m = re.search(r'class\s+' + re.escape(simple) + r'\b[^{]*\{', src)
        if not m:
            continue
        i, depth = m.end(), 1
        while i < len(src) and depth:
            depth += {'{': 1, '}': -1}.get(src[i], 0); i += 1
        body = re.sub(r'\{[^{}]*\}', '', src[m.end():i - 1])  # drop method bodies (1 level)
        fields = []
        for fm in re.finditer(r'((?:@\w+(?:\([^)]*\))?\s+)*)(?:public\s+|private\s+|protected\s+)(?!static|class|final\s+static)([\w.<>,\[\] ?]+)\s+(\w+)\s*(?:=[^;]*)?;', body):
            ann, typ, name = fm.group(1), fm.group(2).strip(), fm.group(3)
            req = bool(re.search(r'@(NotNull|NotBlank|NotEmpty)', ann))
            fields.append(name + ":" + typ.split(".")[-1] + ("!" if req else ""))
        return fields
    return None

routes = []
for path, src in sources.items():
    if "@RestController" not in src:
        continue
    cm = CLASS_MAP.search(src.split("class", 1)[0] + src.split("class", 1)[1][:300] if "class" in src else src)
    prefix = cm.group(1) if cm else ""
    for m in MAP.finditer(src):
        args = m.group(3) or ""
        pm = re.search(r'"([^"]*)"', args)
        sub = pm.group(1) if pm else ""
        full = (prefix + ("/" if sub and not sub.startswith("/") and prefix else "") + sub) or "/"
        full = re.sub(r'\{(\w+):[^}]+\}', r'{\1}', full)
        if any(full.startswith(b) or (full + "/").startswith(b) for b in BLOCKED) or full == "/billing/webhook":
            continue
        sig_start = src.find("(", src.find(" ", m.end()))
        sig = src[m.end(): src.find("{", m.end())]
        name = re.search(r'\s(\w+)\s*\(', sig)
        params = []
        for pv in re.finditer(r'@(PathVariable|RequestParam)(\(([^)]*)\))?\s+(?:final\s+)?([\w.<>]+)\s+(\w+)', sig):
            opts = pv.group(3) or ""
            nm = re.search(r'(?:value|name)\s*=\s*"([^"]+)"', opts) or re.search(r'^"([^"]+)"', opts.strip())
            pname = nm.group(1) if nm else pv.group(5)
            if pv.group(1) == "RequestParam":
                optional = "required = false" in opts.replace("required=false", "required = false") or "defaultValue" in opts
                params.append(pname + ("?" if optional else ""))
        body = re.search(r'@RequestBody\s+(?:@\w+\s+)*([\w.<>]+)\s+\w+', sig)
        r = {"method": m.group(1).upper(), "path": full, "op": name.group(1) if name else None,
             "area": os.path.basename(os.path.dirname(path))}
        if params: r["query"] = params
        if body:
            t = body.group(1)
            r["body"] = t.split(".")[-1]
            f = dto_fields(t)
            if f is not None: r["bodyFields"] = f
        routes.append(r)

seen, out = set(), []
for r in sorted(routes, key=lambda r: (r["path"], r["method"])):
    k = (r["method"], r["path"])
    if k not in seen:
        seen.add(k); out.append(r)
json.dump(out, sys.stdout, ensure_ascii=False, indent=0)
