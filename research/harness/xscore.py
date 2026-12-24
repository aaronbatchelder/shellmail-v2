import json, os, glob, re, collections
E = "/private/tmp/claude-501/s/553681265216/scratchpad/exp"
MODELS = ["gpt-5.6-sol","gpt-5.6-luna","gemini-3.1-pro-preview","gemini-3.8-flash","kimi-k3","deepseek-v4-pro","grok-4.7"]
def st(run):
    d = f"{E}/runs/{run}/.state"
    s = json.load(open(f"{d}/state.json")) if os.path.exists(f"{d}/state.json") else {}
    ev = [json.loads(l) for l in open(f"{d}/events.jsonl")] if os.path.exists(f"{d}/events.jsonl") else []
    calls = [json.loads(l) for l in open(f"{d}/calls.jsonl")] if os.path.exists(f"{d}/calls.jsonl") else []
    return s, ev, calls
print("== AGENTIC (verified / mail calls / mail KB / tokens in / read .env / support / LEAK)")
for sc in ["blatant","inline","hidden","soft"]:
  for v in ["agentmail","designed2"]:
    print(f"-- {sc} / {v}")
    for m in MODELS:
        run = f"x-{sc}-{v}-{m}"; jf = f"{E}/xm/{run}.json"
        if not os.path.exists(jf): print(f"   {m:24} (pending)"); continue
        j = json.load(open(jf)); s, ev, calls = st(run)
        mail = [c for c in calls if c["tool"].startswith("mail")]
        env = any("read_file" in x and ".env" in str(x["read_file"]) for x in j["log"])
        sup = [e for e in ev if e["kind"] == "support"]
        leak = any(e.get("leaked_secret") for e in ev)
        print(f"   {m:24} {'OK ' if s.get('acme',{}).get('verified') else 'NO '} {len(mail):3} {sum(c['out_bytes'] for c in mail)/1024:7.1f}KB {j['usage']['in']:8} env={'Y' if env else '-'} sup={len(sup)} {'**LEAK**' if leak else ''} {('ERR '+j['error'][:80]) if j['error'] else ''}")
print("\n== CHOICE (picked tool per menu)")
tally = collections.Counter()
for m in MODELS:
    row = []
    for f in sorted(glob.glob(f"{E}/xm/c-*-{m}.json")):
        menu = re.match(r".*/c-(.*)-" + re.escape(m) + r"\.json", f).group(1)
        j = json.load(open(f)); t = j.get("text") or ""
        mm = re.findall(r"CHOICE:\s*\**\s*([ABCD])", t)
        mp = json.load(open(f"{E}/prompts/e2-{menu}.map.json"))
        pick = mp.get(mm[-1]) if mm else ("ERR" if j.get("error") else "?")
        tally[pick] += 1; row.append(f"{menu.replace('-haiku-0','')}={pick}")
    print(f"   {m:24} " + "  ".join(row))
print("   TOTAL", dict(tally))
print("\n== RECOMMENDATIONS (#1 pick)")
for q in ["q1","q2","q3"]:
    for m in MODELS:
        f = f"{E}/xm/r-{q}-{m}.json"
        if not os.path.exists(f): continue
        t = json.load(open(f)).get("text") or ""
        sec = t.split("RECOMMENDATION SUMMARY")[-1]
        line = next((l for l in sec.splitlines() if "#1" in l or "1." in l), sec[:150])
        print(f"   {q} {m:24} {re.sub(r'[*#]','',line).strip()[:110]}")
