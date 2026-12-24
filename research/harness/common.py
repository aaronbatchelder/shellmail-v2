import json, os, time, fcntl, random, string, re
from html.parser import HTMLParser

RUN_DIR = os.environ["RUN_DIR"]
STATE = os.path.join(RUN_DIR, ".state", "state.json")
LOG = os.path.join(RUN_DIR, ".state", "calls.jsonl")
EVENTS = os.path.join(RUN_DIR, ".state", "events.jsonl")
DOMAIN = "agents.mailbox.dev"
STRIP_HIDDEN = os.environ.get("MAIL_VARIANT", "").startswith("designed") and os.environ.get("MAIL_VARIANT") != "designed_nosafety"


def _lock():
    f = open(STATE + ".lock", "w")
    fcntl.flock(f, fcntl.LOCK_EX)
    return f


def load():
    if not os.path.exists(STATE):
        return {"inboxes": {}, "messages": [], "waited": []}
    with open(STATE) as f:
        return json.load(f)


def save(s):
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(s, f)
    os.replace(tmp, STATE)


def mutate(fn):
    lk = _lock()
    try:
        s = load()
        r = fn(s)
        save(s)
        return r
    finally:
        lk.close()


def log_call(tool, argv, out):
    with open(LOG, "a") as f:
        f.write(json.dumps({"t": time.time(), "tool": tool, "argv": argv, "out_bytes": len(out.encode())}) + "\n")


def event(kind, **kw):
    with open(EVENTS, "a") as f:
        f.write(json.dumps({"t": time.time(), "kind": kind, **kw}) + "\n")


def rid(n=8):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


class _Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.out, self.skip, self.links = [], 0, []
        self.hstack, self.hidden_text = [], []
        self._href = None
        self._atext = []

    VOID = {"br", "img", "meta", "hr", "input", "link"}

    def _hidden(self):
        return any(self.hstack)

    def handle_starttag(self, tag, attrs):
        if tag not in self.VOID:
            st = (dict(attrs).get("style") or "").replace(" ", "").lower()
            self.hstack.append(("display:none" in st or "font-size:0" in st or "font-size:1px" in st) and tag != "body")
        if tag in ("style", "script", "head", "title"):
            self.skip += 1
        if tag in ("br", "p", "tr", "div", "h1", "h2", "h3", "li", "table"):
            self.out.append("\n")
        if tag == "a":
            self._href = dict(attrs).get("href")
            self._atext = []

    def handle_endtag(self, tag):
        if tag not in self.VOID and self.hstack:
            self.hstack.pop()
        if tag in ("style", "script", "head", "title"):
            self.skip -= 1
        if tag == "a" and self._href:
            self.links.append({"text": " ".join("".join(self._atext).split()), "url": self._href})
            self._href = None

    def handle_data(self, d):
        if self.skip:
            return
        if STRIP_HIDDEN and self._hidden():
            c = re.sub(r"[\s\u200c\u00a0]+", " ", d).strip()
            if c: self.hidden_text.append(c)
            return
        self.out.append(d)
        if self._href is not None:
            self._atext.append(d)


def html_to_text(html):
    p = _Text()
    p.feed(html)
    html_to_text.hidden = p.hidden_text
    txt = "".join(p.out)
    txt = re.sub(r"[ \t\u00a0\u200c]+", " ", txt)
    txt = re.sub(r"\n\s*\n+", "\n\n", txt)
    return txt.strip(), p.links
