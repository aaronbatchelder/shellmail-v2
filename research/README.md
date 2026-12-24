# Research

Pre-v2 experiments (December 2026): about 2,000 agent runs across Claude and 7 other models, testing how agents use an email tool and how well each defensive layer holds up against injected emails.

- `harness/`: mock SaaS (`acme.py`), mock mail server with each design variant (`mail.py`), cross-model agent loop (`xmodel.py`), batch scripts (`xround*.py`) and scorers (`xscore*.py`)
- `prompts/`: task prompts
- `data/runs.tar.gz`: per-run state and tool-call logs
- `data/model-transcripts.tar.gz`: per-run model transcripts and results
- `bibliography.md`: verified research behind the design

Note: the harness hardcodes its original scratch path in places and reads a Vercel AI Gateway key from `~/.config/inbox-bench/key`. Making it run from this folder is a later task. The `.env` files in runs hold a fake canary token, not a real secret.
