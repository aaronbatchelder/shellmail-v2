# Verified bibliography (checked 2026-12-24 against source pages)
| Decision | Source | Claim it supports |
|---|---|---|
| Context minimization, Dual LLM | Beurer-Kellner et al., "Design Patterns for Securing LLM Agents against Prompt Injections", arXiv 2506.08837 (2025) | Named patterns; uses an email/calendar assistant example |
| Quarantined reader | Willison, "The Dual LLM pattern...", simonwillison.net/2023/Apr/25/dual-llm-pattern/ | Privileged LLM never sees untrusted text |
| Typed outputs / data-flow | Debenedetti et al., "Defeating Prompt Injections by Design" (CaMeL), arXiv 2503.18813 | 77% AgentDojo tasks with provable security vs 84% undefended |
| Spotlighting/labels | Hines et al., arXiv 2403.14720 (2024) | Attack success >50% -> <2% |
| Prompt/data separation | Chen et al., StruQ, USENIX Sec 2025, arXiv 2402.06363 | |
| Capability limits | Willison, "The lethal trifecta for AI agents", simonwillison.net/2025/Jun/16/the-lethal-trifecta/ (blog, not paper) | |
| Monitor only restricts | Greenblatt et al., "AI Control", arXiv 2312.06942 | trusted monitoring |
| Detectors not enough | Nasr, Carlini et al., "The Attacker Moves Second", arXiv 2510.09023 | 12 defenses bypassed >90% |
| Detectors not enough | Zhan et al., "Adaptive Attacks Break Defenses...", NAACL 2025 Findings, arXiv 2503.00061 | 8 defenses, >50% ASR |
| Detectors not enough | Liu et al., DataSentinel, IEEE S&P 2025, arXiv 2504.11358 | |
| Email is a vector | EchoLeak CVE-2025-32711 (NVD) + Reddy & Gujral arXiv 2509.10540 | one email, zero-click exfil, evaded classifier |
| Email is a vector / benchmark | LLMail-Inject, Abdelnabi et al., arXiv 2506.09956 | 208k attacks; 32% vs SecAlign, 58% GPT-4o |
| Email/agents benchmark | Greshake et al., AISec'23, arXiv 2302.12173; AgentDojo arXiv 2406.13352; InjecAgent ACL'24 Findings arXiv 2403.02691; Liu et al. USENIX'24 arXiv 2310.12815 | |
Gaps: no paper for hidden-text stripping; no paper testing "restrict-only" monitor -> our benchmark fills these.
Unverified: Aim Security EchoLeak blog (redirects), MSRC LLMail-Inject announcement (redirects).
