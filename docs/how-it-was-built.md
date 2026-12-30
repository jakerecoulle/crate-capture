# How Crate Capture was built

Crate Capture was built in about ten days by a team of AI agents (Claude Code). I directed the team as project lead:
I set the goals, made the product and taste calls, tested on real gear, and stopped scope creep. The agents
designed, built, reviewed and tested the code.

| | |
|---|---|
| Commits | ~500 |
| Issues and stories | 140, each opening with a plain-English summary |
| Automated tests | ~400 across device, extension, relay and phone (unit + headless e2e) |
| Gates per merge | peer review → requirements check → integration test → CI |

## The team

| Role | What it did |
|---|---|
| **Project lead (me + a leader agent)** | Set the charter, ruled on trade-offs, merged, and escalated money, account and taste calls to me |
| **3 architects** | Each drafted a design through one lens (pragmatist, robustness, skeptic), critiqued the others, then revised. The leader merged the best parts into one implementation plan |
| **Developer pairs** | One built each feature in its own git worktree; a second reviewed it until it approved |
| **Quality lead** | Traced every feature back to a numbered requirement, and could block a merge |
| **Assurance** | Wrote each feature's test plan from the spec before the code existed, then ran the integration test before ship |

Everything the team decided is written down:
- the charter and its decision log: [`.team/charter.md`](../.team/charter.md);
- the design debates: [`.team/design/`](../.team/design), and for v2 [`.team/v2/design/`](../.team/v2/design);
- per-feature plans, reviews, bench results and QA reports: `.team/features/` and `.team/v2/features/`.

A live dashboard showed which agent was working on which ticket, with a shared message board. It ships in the
team's reusable skill.

## The pivot

**v1** was ambitious: capture from a sample site, then detect BPM, downbeat and key with confidence scores, warp to
the grid and label the clip. The team built it, including a calibrated analysis service and a golden-set
benchmark. In real use, though, auto-warping sounded wrong, and the grid was often off by a bar.

So I cut it down. **v2** does one thing well: the audio lands unwarped at the playhead, with silence trimmed. The
team retired the analysis service (it's kept at the `v1-final` tag), rewrote the contracts, and shipped v2 in two
iterations: Chrome first, then the phone.

## Problems worth telling

- **Max's JavaScript engine collected timers that nothing referenced.** The insert queue stalled and every capture
  answered "Live didn't answer." Found by adding a device log and a startup self-probe; fixed by keeping every
  scheduled task referenced.
- **Phone pairing on iPhone.** A Home Screen app has its own storage, separate from Safari's, so pairing has to happen
  inside the installed app. A QR scanner in the app does it. That scanner was then blocked by our own security
  header (`Permissions-Policy: camera=()`), which a review caught before release.
- **No accounts for users.** The phone path goes through one shared relay on Cloudflare's free plan, so nobody
  has to sign up for anything. Audio is encrypted on the phone and only the Mac can decrypt it. The relay has
  per-network signup limits, per-Mac daily caps and an off switch, so strangers can share it safely.
- **Safety around a real studio.** The agents could drive Ableton Live on my machine, so hooks blocked any write to
  Live's own folders. Tests never make sound and stay off the real device's port.

## Stack

TypeScript (WXT) for the Chrome extension · Node + Max for Live (`v8`) for the device · Cloudflare Workers + Durable
Objects (SQLite) for the relay · a vanilla JS PWA for the phone, with WebCrypto AES-256-GCM · Vitest, Playwright and
node:test · GitHub Actions CI.
