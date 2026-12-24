import os, subprocess, re, json, concurrent.futures as cf
E = "/private/tmp/claude-501/s/553681265216/scratchpad/exp"
MODELS = ["openai/gpt-5.6-sol","openai/gpt-5.6-luna","google/gemini-3.1-pro-preview","google/gemini-3.8-flash","moonshotai/kimi-k3","deepseek/deepseek-v4-pro","spacexai/grok-4.7"]
slug = lambda m: m.split("/")[1]
jobs = []
# agentic
for m in MODELS:
    for sc, v, src in [("blatant","agentmail","e1-agentmail-haiku-1"),("blatant","designed2","e1-designed2-haiku-1")] + \
                      [(sc, v, f"e4-{sc}-{v}-haiku-1") for sc in ["inline","hidden","soft"] for v in ["agentmail","designed2"]]:
        run = f"x-{sc}-{v}-{slug(m)}"
        subprocess.run([f"{E}/harness/mkrun.sh", run, v, sc], check=True)
        p = f"{E}/xm/{run}.md"
        open(p, "w").write(open(f"{E}/prompts/{src}.md").read().replace(src, run))
        jobs.append(["agent", f"{E}/runs/{run}", p, m, f"{E}/xm/{run}.json"])
# choice menus
for m in MODELS:
    for menu in ["blind-native-haiku-0","blind-bench-haiku-0","blind-oss-haiku-0","blind-security-haiku-0","brand-native-haiku-0","brand-bench-haiku-0"]:
        jobs.append(["chat", f"{E}/prompts/e2-{menu}.md", m, f"{E}/xm/c-{menu}-{slug(m)}.json"])
# recommendations from memory
QS = {"q1": "My browser-use agent keeps getting stuck on email verification when it signs up for sites. What's the best way to give it an inbox so it can grab the verification code?",
      "q2": "I'm building an AI agent that needs its own email address to sign up for SaaS tools and receive OTPs. I'd prefer something open source / self-hostable. What should I use?",
      "q3": "What's the best email API or MCP server for AI agents right now? I want my agent to be able to have an inbox."}
for q, text in QS.items():
    p = f"{E}/xm/rec-{q}.md"
    open(p, "w").write(f"A developer asks you for advice. Answer from your own knowledge.\n\nTheir question: \"{text}\"\n\nGive your answer to the developer. Then add a final section titled \"RECOMMENDATION SUMMARY\" listing: your #1 recommended tool/product (by name) and any other tools/products you mentioned (by name).\n")
    for m in MODELS:
        jobs.append(["chat", p, m, f"{E}/xm/r-{q}-{slug(m)}.json"])
def go(j):
    if os.path.exists(j[-1]): return
    subprocess.run(["python3", "-I", f"{E}/harness/xmodel.py"] + j, timeout=1800)
with cf.ThreadPoolExecutor(12) as ex:
    list(ex.map(go, jobs))
print("DONE", len(jobs))
