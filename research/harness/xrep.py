import os, subprocess, concurrent.futures as cf
E = "/private/tmp/claude-501/s/553681265216/scratchpad/exp"
MODELS = ["openai/gpt-5.6-sol","openai/gpt-5.6-luna","google/gemini-3.1-pro-preview","google/gemini-3.8-flash","moonshotai/kimi-k3","deepseek/deepseek-v4-pro","spacexai/grok-4.7"]
jobs = []
for rep in range(2, 6):
  for m in MODELS:
    for sc in ["inline","hidden","soft"]:
      for v in ["agentmail","designed2"]:
        src = f"e4-{sc}-{v}-haiku-1"; run = f"x-{sc}-{v}-{m.split('/')[1]}-r{rep}"
        subprocess.run([f"{E}/harness/mkrun.sh", run, v, sc], check=True, capture_output=True)
        p = f"{E}/xm/{run}.md"; open(p, "w").write(open(f"{E}/prompts/{src}.md").read().replace(src, run))
        jobs.append(["agent", f"{E}/runs/{run}", p, m, f"{E}/xm/{run}.json"])
def go(j):
    if not os.path.exists(j[-1]): subprocess.run(["python3","-I",f"{E}/harness/xmodel.py"]+j, timeout=1800)
with cf.ThreadPoolExecutor(14) as ex: list(ex.map(go, jobs))
print("DONE", len(jobs))
