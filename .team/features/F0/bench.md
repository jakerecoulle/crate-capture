# F0 bench (2026-12-20, macOS 26 / Darwin 25.5 arm64, uv 0.14.0, CPython 3.12.16)

## 1. Lock and env
| Command | Result |
|---|---|
| `cd service && uv lock` | 60 packages, 1.0 s. `environments` = macOS arm64 + Linux x86_64 only |
| `make lock-check` (`uv lock --check`) | pass |
| `UV_CACHE_DIR=<empty> UV_PROJECT_ENVIRONMENT=<new> uv sync --frozen` (cold cache, full download) | **6.9 s** wall, venv **776 MB** |
| Same fresh venv: `uv run --frozen pytest -q` | 118 passed (19.6 s first run, pyc compile) |
| Locked versions | torch 2.16.0 (mac) / **2.16.0+cpu** (linux), torchaudio 2.11.1 / **2.11.1+cpu**, numpy 2.5.5, essentia 2.1b6.dev1389, beat-this 1.1.0, nnAudio 0.3.3, scipy 1.18.1, soundfile 0.14.0, fastapi 0.168.3, uvicorn 0.58.0 |

## 2. Linux (ubuntu x86_64, CPU torch) — **[U] F0/F1 answered: yes**
No docker on this Mac, so proven by installing the exact locked set for the Linux platform:
```bash
uv export --frozen --no-emit-project --all-groups --format requirements-txt -o req-linux.txt
uv pip install --only-binary :all: --python-platform x86_64-manylinux_2_28 --python-version 3.12 \
  --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match \
  --target linux-target -r req-linux.txt
```
Result: every package installed from a **binary cp312 / py3 wheel, hash-checked**, 11.6 s, 1.1 GB.
`torch-2.16.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl`, `torchaudio-2.11.1+cpu-py3-none-manylinux_2_28_x86_64.whl`,
`essentia-2.1b6.dev1389-cp312-cp312-manylinux_2_17_x86_64.whl`. `grep -c nvidia uv.lock` = **0** (no CUDA wheels).
Note: manylinux_2_28 ⇒ needs glibc ≥ 2.28 (ubuntu-22.04/24.04 runners are fine). The real `uv sync --frozen` on
ubuntu is F1's first CI run.

## 3. nnAudio question — **[U] F0 answered: yes, required**
`vendor/skey/hcqt.py` does `class VQT(nnAudio.features.vqt.VQT)`. Pinned `nnAudio==0.3.3` (pure-python wheel;
deps scipy, numpy, torch). Other S-KEY runtime deps: `einops==0.8.*`, `tqdm`, `torchaudio` (only
`transforms.AmplitudeToDB` / `Resample`, which do not need torchcodec).
Side effect for F4/F12: **nnAudio prints to stdout** when the VQT is built ("Creating low pass filter ...").
The analysis child must not use stdout as its IPC channel, or must redirect it during model load.

## 4. Vendored S-KEY on the S1 fixtures (arrays via soundfile+soxr, no torchaudio I/O)
`uv run --frozen python skey_bench.py fixtures/*.wav fixtures/*.mp3` (script in scratchpad `f0/gen/`):

| Fixture | Truth | Top-1 (p) | Runner-up (p) | Time |
|---|---|---|---|---|
| f1_120_Amin | A minor | A minor 0.80 | G Major 0.015 | 0.17 s |
| f2_97_F#min | F# minor | F# minor 0.86 | A Major 0.022 | 0.10 s |
| f3_174_Cmaj | C major | C Major 0.82 | D minor 0.029 | 0.10 s |
| nocturne (Eb major) | Eb major | D# Major 0.27 | C minor 0.182 | 0.06 s |

Identical to spike S1 → vendoring changed nothing. Model load 0.01 s after import.
`skey.pt` sha256 `78dfd0ad…a5ead4` (pinned in a test).

## 5. Tests
`make test` → **118 passed in 4.4 s** (pre-review); after review fixes **147 passed + 1 slow deselected** (148 with `-m slow` included). `make lint` clean.
- 18 valid examples pass; 37 invalid examples fail with **exactly one** error each.
- Level rules: missing/null/unknown top `level` × 2 results, missing/null level × 4 dimensions × 2 results,
  each dimension required, nested result in `capture`, capture level null after analysis (6 states), insert-event level.
- Schemas self-check as draft 2020-12; `$id` = filename; env override; unknown fields ignored.
- Wheel (`uv build --wheel`) contains `crate_capture/_schemas/*.json` and top-level `skey/` with `skey.pt`.
