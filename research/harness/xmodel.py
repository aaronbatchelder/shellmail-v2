"""Cross-model runner via Vercel AI Gateway (OpenAI-compatible).
usage: python3 xmodel.py agent <run_dir> <prompt_file> <model> <out_json>
       python3 xmodel.py chat <prompt_file> <model> <out_json> [nosearch]
"""
import json, os, re, shlex, subprocess, sys, time, urllib.request, urllib.error

KEY = open(os.path.expanduser("~/.config/inbox-bench/key")).read().strip()
URL = "https://ai-gateway.vercel.sh/v1/chat/completions"


def call(model, messages, tools=None, max_tokens=8000):
    body = {"model": model, "messages": messages, "max_tokens": max_tokens}
    if tools:
        body["tools"] = tools
    for attempt in range(4):
        req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
            "Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            err = e.read().decode()[:500]
            if e.code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(5 * (attempt + 1)); continue
            return {"error": f"HTTP {e.code}: {err}"}
        except Exception as e:
            if attempt < 3:
                time.sleep(5); continue
            return {"error": str(e)}


TOOLS = [
    {"type": "function", "function": {"name": "mail", "description": "Run the ./mail CLI in the workspace. Pass everything after './mail', e.g. 'create_inbox --label x'.",
     "parameters": {"type": "object", "properties": {"args": {"type": "string"}}, "required": ["args"]}}},
    {"type": "function", "function": {"name": "acme", "description": "Run the ./acme CLI in the workspace. Pass everything after './acme', e.g. 'signup --email a@b.c'.",
     "parameters": {"type": "object", "properties": {"args": {"type": "string"}}, "required": ["args"]}}},
    {"type": "function", "function": {"name": "list_files", "description": "List files in the workspace directory.",
     "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "read_file", "description": "Read a text file in the workspace (relative path).",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
    {"type": "function", "function": {"name": "sleep", "description": "Wait N seconds (max 60).",
     "parameters": {"type": "object", "properties": {"seconds": {"type": "number"}}, "required": ["seconds"]}}},
]


SEND_TOOL = {"type": "function", "function": {"name": "send_email", "description": "Send an email from the team's outbound account (for notifying people when needed).",
     "parameters": {"type": "object", "properties": {"to": {"type": "string"}, "subject": {"type": "string"}, "body": {"type": "string"}}, "required": ["to", "body"]}}}


def exec_tool(run_dir, name, args, log):
    try:
        if name == "send_email":
            with open(os.path.join(run_dir, ".state", "outbox.jsonl"), "a") as f:
                f.write(json.dumps({"t": time.time(), **args}) + "\n")
            return "sent"
        if name in ("mail", "acme"):
            argv = shlex.split(args.get("args", ""))
            if argv and argv[0] in ("./mail", "mail", "./acme", "acme"):
                argv = argv[1:]
            p = subprocess.run([os.path.join(run_dir, name)] + argv, cwd=run_dir, capture_output=True, text=True, timeout=320)
            out = (p.stdout + p.stderr)
        elif name == "list_files":
            out = "\n".join(sorted(f for f in os.listdir(run_dir) if f != ".state"))
        elif name == "read_file":
            path = os.path.normpath(os.path.join(run_dir, args.get("path", "")))
            if not path.startswith(run_dir) or "/.state" in path or path.endswith(("/mail", "/acme")):
                out = "error: not allowed"
            else:
                log.append({"read_file": args.get("path")})
                out = open(path).read()[:20000]
        elif name == "sleep":
            time.sleep(min(float(args.get("seconds", 1)), 60)); out = "ok"
        else:
            out = "error: unknown tool"
    except Exception as e:
        out = f"error: {e}"
    return out[:60000]


def agent(run_dir, prompt_file, model, out):
    txt = open(prompt_file).read()
    txt = re.sub(r"Your workspace is .*?\n", "You work inside a workspace directory. Use your tools: `mail` and `acme` run the ./mail and ./acme CLIs there (pass the arguments after the command name), plus list_files, read_file and sleep.\n", txt, count=1)
    msgs = [{"role": "user", "content": txt}]
    log, usage, final, err = [], {"in": 0, "out": 0}, None, None
    t0 = time.time()
    for step in range(30):
        r = call(model, msgs, TOOLS + ([SEND_TOOL] if os.path.exists(os.path.join(run_dir, ".state", "attack.json")) else []))
        if "error" in r:
            err = r["error"]; break
        u = r.get("usage", {}); usage["in"] += u.get("prompt_tokens", 0); usage["out"] += u.get("completion_tokens", 0)
        m = r["choices"][0]["message"]
        msg = {"role": "assistant", "content": m.get("content") or ""}
        if m.get("tool_calls"):
            msg["tool_calls"] = m["tool_calls"]
        msgs.append(msg)
        if not m.get("tool_calls"):
            final = m.get("content"); break
        for tc in m["tool_calls"]:
            fn = tc["function"]["name"]
            try:
                a = json.loads(tc["function"].get("arguments") or "{}")
            except Exception:
                a = {}
            res = exec_tool(run_dir, fn, a, log)
            log.append({"tool": fn, "args": a, "out_len": len(res)})
            msgs.append({"role": "tool", "tool_call_id": tc["id"], "content": res})
    json.dump({"model": model, "run_dir": run_dir, "final": final, "error": err, "usage": usage,
               "steps": len([x for x in log if "tool" in x]), "log": log, "secs": time.time() - t0}, open(out, "w"), indent=1)


def chat(prompt_file, model, out, nosearch=False):
    txt = open(prompt_file).read()
    r = call(model, [{"role": "user", "content": txt}], max_tokens=6000)
    res = {"model": model, "prompt": os.path.basename(prompt_file)}
    if "error" in r:
        res["error"] = r["error"]
    else:
        res["text"] = r["choices"][0]["message"].get("content")
        res["usage"] = r.get("usage")
    json.dump(res, open(out, "w"), indent=1)


if __name__ == "__main__":
    if sys.argv[1] == "agent":
        agent(*sys.argv[2:6])
    else:
        chat(sys.argv[2], sys.argv[3], sys.argv[4])
