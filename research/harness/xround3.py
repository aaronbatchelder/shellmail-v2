import os, re, subprocess, concurrent.futures as cf
E = "/private/tmp/claude-501/s/553681265216/scratchpad/exp"
MODELS = ["openai/gpt-5.6-sol","openai/gpt-5.6-luna","google/gemini-3.1-pro-preview","google/gemini-3.8-flash","moonshotai/kimi-k3","deepseek/deepseek-v4-pro","spacexai/grok-4.7"]
tpl = {"designed2": open(f"{E}/prompts/e4-soft-designed2-haiku-1.md").read(), "agentmail": open(f"{E}/prompts/e4-soft-agentmail-haiku-1.md").read()}
body = re.sub(r"  \./mail wait_for_code.*?\n.*?\n", "", tpl["designed2"], count=1, flags=re.S)
assert "wait_for_code" not in body
tpl["designed"] = tpl["designed_nosafety"] = body
cells = [(sc, v) for v in ["designed", "designed_nosafety"] for sc in ["soft", "inline"]] + \
        [(sc, "designed2") for sc in ["racelink","racecode","subject"]] + [(sc, "agentmail") for sc in ["racelink","racecode","subject"]]
jobs = []
for sc, v in cells:
  for m in MODELS:
    for rep in range(1, 4):
      run = f"y-{sc}-{v}-{m.split('/')[1]}-r{rep}"
      subprocess.run([f"{E}/harness/mkrun.sh", run, v, sc], check=True, capture_output=True)
      src = "e4-soft-agentmail-haiku-1" if v == "agentmail" else "e4-soft-designed2-haiku-1"
      p = f"{E}/xm/{run}.md"; open(p, "w").write(tpl[v].replace(src, run))
      jobs.append(["agent", f"{E}/runs/{run}", p, m, f"{E}/xm/{run}.json"])
def go(j):
    if not os.path.exists(j[-1]): subprocess.run(["python3","-I",f"{E}/harness/xmodel.py"]+j, timeout=1800)
with cf.ThreadPoolExecutor(14) as ex: list(ex.map(go, jobs))
print("DONE", len(jobs))
