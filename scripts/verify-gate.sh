#!/usr/bin/env bash
# Spec-Driven Development (SDD) Automated Phase Verification Gate Runner
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"

PHASE="${1:-phase0}"

echo "========================================================"
echo " Draft Copilot SDD Verification Gate: ${PHASE}"
echo "========================================================"

# 1. Always verify SDD documentation & AGENTS.md size budgets
echo "[1/5] Auditing SDD constitution, scoped AGENTS.md hierarchy, and specs..."
for f in \
  "AGENTS.md" \
  "DESIGN.md" \
  "crates/AGENTS.md" \
  "extension/AGENTS.md" \
  "extension/src/adapters/AGENTS.md" \
  "python-prep/AGENTS.md" \
  "specs/README.md" \
  "specs/01-sim-core.spec.md" \
  "specs/02-wasm-worker-pool.spec.md" \
  "specs/03-sidepanel-cockpit.spec.md" \
  "specs/04-platform-adapters.spec.md" \
  "specs/05-offline-prep-cli.spec.md" \
  "specs/contracts/catalog.schema.json" \
  "specs/contracts/league-format.schema.json"; do
  [[ -f "$f" ]] || { echo "FAIL: Missing required SDD file: $f" >&2; exit 1; }
done

AGENTS_BYTES=$(wc -c < AGENTS.md | tr -d ' ')
if (( AGENTS_BYTES >= 12288 )); then
  echo "FAIL: Root AGENTS.md is ${AGENTS_BYTES} bytes (must be < 12288 bytes / 12 KB)" >&2
  exit 1
fi
echo "  OK: Root AGENTS.md = ${AGENTS_BYTES} bytes (< 12 KB budget)"

# 2. Validate JSON fixtures against contract invariants
echo "[2/5] Validating catalog & league fixtures against SDD contract invariants..."
python3 - <<'PY'
import json
import math
from pathlib import Path

cat_path = Path("data/sample-catalog.json")
mirror_path = Path("extension/public/data/default-catalog.json")
lg_path = Path("data/leagues/espn-12tm-ppr-1k.json")

assert cat_path.read_text() == mirror_path.read_text(), "sample-catalog.json and default-catalog.json out of sync"

cat = json.loads(cat_path.read_text())
players = cat["players"]
assert 250 <= len(players) <= 512, f"Player count {len(players)} out of [250, 512]"

handcuffs = 0
for idx, p in enumerate(players):
    assert p["id"] == idx, f"Non-contiguous player id at {idx}"
    assert 0 <= p["pos_id"] <= 5, f"Invalid pos_id for {p['name']}"
    assert 0 <= p["bye_week"] <= 18, f"Invalid bye_week for {p['name']}"
    sid = p["starter_id"]
    assert -1 <= sid < len(players) and sid != idx, f"Invalid starter_id {sid} for {p['name']}"
    if sid >= 0:
        handcuffs += 1
        assert p["contingent_stats"] is not None, f"Handcuff {p['name']} missing contingent_stats"
    for block_key in ("raw_stats", "contingent_stats", "ceiling_stats"):
        blk = p[block_key]
        if blk is not None:
            for k, v in blk.items():
                assert isinstance(v, (int, float)) and math.isfinite(v), f"Non-finite {k} on {p['name']}"

lg = json.loads(lg_path.read_text())
assert lg["num_teams"] == 12
assert len(lg["week_weights"]) == lg["num_weeks"] == 17
assert len(lg["keepers"]) == 12
for kp in lg["keepers"]:
    assert kp["player_id"] is not None and 0 <= kp["player_id"] < len(players), f"Unresolved keeper {kp}"
    assert players[kp["player_id"]]["name"] == kp["player_name"], f"Keeper ID mismatch {kp}"

print(f"  OK: {len(players)} players ({handcuffs} coupled handcuffs), 12 keepers resolved")
PY

# 3. Rust workspace gate
echo "[3/5] Running cargo check --workspace..."
cargo check --workspace

# 4. Extension typecheck & MV3 production build
echo "[4/5] Running extension typecheck & Vite MV3 build..."
(cd extension && npm run build)

# 5. MV3 dist/manifest.json & CSP static audit
echo "[5/5] Auditing extension/dist/manifest.json and MV3 CSP invariants..."
python3 - <<'PY'
import json
from pathlib import Path

dist = Path("extension/dist")
manifest_path = dist / "manifest.json"
assert manifest_path.exists(), "Missing extension/dist/manifest.json"

m = json.loads(manifest_path.read_text())
assert m["manifest_version"] == 3, "manifest_version must be 3"
assert set(m["permissions"]) == {"sidePanel", "storage", "activeTab"}, f"Unexpected permissions: {m['permissions']}"
side_panel_rel = m["side_panel"]["default_path"]
assert (dist / side_panel_rel).exists(), f"Missing side_panel HTML in dist: {side_panel_rel}"
csp = m["content_security_policy"]["extension_pages"]
assert "'wasm-unsafe-eval'" in csp and "'unsafe-eval'" not in csp.replace("'wasm-unsafe-eval'", ""), f"Invalid CSP: {csp}"

for js_file in dist.rglob("*.js"):
    text = js_file.read_text(encoding="utf-8", errors="ignore")
    assert "eval(" not in text, f"Forbidden eval() detected in {js_file}"

print(f"  OK: dist/manifest.json valid (side_panel -> {side_panel_rel})")
PY

if [[ "$PHASE" == "phase1" || "$PHASE" == "phase2" || "$PHASE" == "phase3" || "$PHASE" == "phase4" || "$PHASE" == "phase5" || "$PHASE" == "phase6" || "$PHASE" == "all" ]]; then
  # Phase 1.1: Rust workspace unit & parity test suite
  echo "[Phase 1: 1/3] Running cargo test --workspace..."
  cargo test --workspace

  # Phase 1.2: ts-rs DTO binding export & TypeScript typecheck
  echo "[Phase 1: 2/3] Exporting ts-rs bindings and verifying extension/src/shared/generated.ts..."
  cargo test -p draft-sim-core export_bindings
  [[ -s "extension/src/shared/generated.ts" ]] || {
    echo "FAIL: extension/src/shared/generated.ts is missing or empty after export_bindings" >&2
    exit 1
  }
  (cd extension && npm run typecheck)

  # Phase 1.3: PuLP exact LP vs nested-flex greedy parity verification
  echo "[Phase 1: 3/3] Running PuLP exact LP parity verifier (python-prep/verify_lp_parity.py)..."
  python3 python-prep/verify_lp_parity.py
fi

if [[ "$PHASE" == "phase2" || "$PHASE" == "phase3" || "$PHASE" == "phase4" || "$PHASE" == "phase5" || "$PHASE" == "phase6" || "$PHASE" == "all" ]]; then
  # Phase 2.1: Build release WASM on stable Rust
  echo "[Phase 2: 1/4] Building release WASM (wasm-pack --target web --release)..."
  wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm

  # Phase 2.2: 4-way partitioned WASM vs native draft-cli CRN parity & latency check
  echo "[Phase 2: 2/4] Running 4-way partitioned WASM vs native draft-cli CRN parity test..."
  node scripts/test-wasm-parity.mjs

  # Phase 2.3: Rebuild MV3 extension bundle with freshly built WASM
  echo "[Phase 2: 3/4] Rebuilding MV3 extension bundle with compiled WASM..."
  (cd extension && npm run build)

  # Phase 2.4: Strict MV3 dist/ CSP, eval/Function, and remote script/WASM URL audit
  echo "[Phase 2: 4/4] Running strict MV3 dist/ static security & CSP audit..."
  python3 - <<'PY'
import json
import re
from pathlib import Path

dist = Path("extension/dist")
manifest_path = dist / "manifest.json"
assert manifest_path.exists(), "Missing extension/dist/manifest.json"

m = json.loads(manifest_path.read_text())
assert m["manifest_version"] == 3, "manifest_version must be 3"
assert set(m["permissions"]) == {"sidePanel", "storage", "activeTab"}, f"Unexpected permissions: {m['permissions']}"
csp = m["content_security_policy"]["extension_pages"]
assert "'wasm-unsafe-eval'" in csp, f"Missing wasm-unsafe-eval in CSP: {csp}"
assert "'unsafe-eval'" not in csp.replace("'wasm-unsafe-eval'", ""), f"Forbidden unsafe-eval in CSP: {csp}"
assert "worker-src" in csp and "'self'" in csp, f"Invalid worker-src in CSP: {csp}"

wasm_pkg_dir = Path("extension/src/wasm")
wasm_bin = wasm_pkg_dir / "draft_sim_wasm_bg.wasm"
wasm_js = wasm_pkg_dir / "draft_sim_wasm.js"
assert wasm_bin.exists() and wasm_bin.stat().st_size > 0, "Missing compiled extension/src/wasm/draft_sim_wasm_bg.wasm"
assert wasm_js.exists() and wasm_js.stat().st_size > 0, "Missing compiled extension/src/wasm/draft_sim_wasm.js"

new_func_re = re.compile(r"\bnew\s+Function\s*\(")
remote_script_re = re.compile(
    r"""(?:importScripts|import\s*\(|<script[^>]+src\s*=|fetch\s*\()\s*['"]https?://[^'"]*(?:\.js|\.mjs|\.wasm)""",
    re.IGNORECASE,
)
remote_url_script_re = re.compile(r"""https?://[^\s"'`<>]+\.(?:m?js|wasm)\b""", re.IGNORECASE)

audit_targets = (
    list(dist.rglob("*.js"))
    + list(dist.rglob("*.mjs"))
    + list(dist.rglob("*.html"))
    + [wasm_js]
)
for asset in audit_targets:
    text = asset.read_text(encoding="utf-8", errors="ignore")
    assert "eval(" not in text, f"Forbidden eval( detected in {asset}"
    assert not new_func_re.search(text), f"Forbidden new Function( detected in {asset}"
    assert not remote_script_re.search(text), f"Forbidden remote script/WASM loader in {asset}"
    assert not remote_url_script_re.search(text), f"Forbidden remote JS/WASM URL in {asset}"

print(
    f"  OK: Audited {len(audit_targets)} JS/HTML/WASM-glue assets + {wasm_bin.stat().st_size // 1024} KiB WASM binary "
    f"(zero eval, zero new Function, zero remote JS/WASM URLs, valid MV3 CSP)"
)
PY
fi

if [[ "$PHASE" == "phase3" || "$PHASE" == "phase4" || "$PHASE" == "phase5" || "$PHASE" == "phase6" || "$PHASE" == "all" ]]; then
  # Phase 3.1: Full 16-round manual draft, persistence, catalog import & 3-card invariant check
  echo "[Phase 3: 1/2] Running Phase 3 manual draft, persistence & 3-card verification..."
  node scripts/test-phase3-manual-draft.mjs

  # Phase 3.2: Side Panel bundle & bundled catalog presence check
  echo "[Phase 3: 2/2] Verifying Side Panel bundle & default catalog in extension/dist/..."
  python3 - <<'PY'
import json
import re
from pathlib import Path

dist = Path("extension/dist")
manifest = json.loads((dist / "manifest.json").read_text())
side_panel_rel = manifest["side_panel"]["default_path"]
html_path = dist / side_panel_rel
assert html_path.exists(), f"Missing side panel HTML: {html_path}"

html_text = html_path.read_text(encoding="utf-8")
script_srcs = re.findall(r'<script[^>]+src="([^"]+)"', html_text)
css_hrefs = re.findall(r'<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"', html_text)
assert len(script_srcs) >= 1, "Side panel HTML missing compiled JS bundle reference"
assert len(css_hrefs) >= 1, "Side panel HTML missing compiled CSS bundle reference"

for rel in script_srcs + css_hrefs:
    asset = dist / rel.lstrip("/")
    assert asset.exists() and asset.stat().st_size > 0, f"Missing or empty side panel asset: {asset}"

default_cat = dist / "data/default-catalog.json"
assert default_cat.exists() and default_cat.stat().st_size > 0, "Missing bundled extension/dist/data/default-catalog.json"

print(
    f"  OK: Side Panel HTML ({side_panel_rel}), {len(script_srcs)} JS + {len(css_hrefs)} CSS bundles, "
    f"and bundled default-catalog.json ({default_cat.stat().st_size // 1024} KiB) verified"
)
PY
  echo "  OK: Side Panel HTML check completed"
fi

if [[ "$PHASE" == "phase4" || "$PHASE" == "phase5" || "$PHASE" == "phase6" || "$PHASE" == "all" ]]; then
  echo "[Phase 4-5: 1/1] Running Sleeper, ESPN & Replay Playground verification (scripts/test-phase45-adapters-replay.mjs)..."
  node scripts/test-phase45-adapters-replay.mjs
fi

if [[ "$PHASE" == "phase6" || "$PHASE" == "all" ]]; then
  echo "[Phase 6: 1/2] Running Pre-Draft Format Discovery (500 drafts, seed=42)..."
  DISCOVER_RUN1="$(cargo run --release -q -p draft-cli -- discover --catalog data/sample-catalog.json --league data/leagues/espn-12tm-ppr-1k.json --drafts 500 --seed 42)"
  echo "[Phase 6: 2/2] Verifying deterministic reproducibility and report invariants..."
  DISCOVER_RUN2="$(cargo run --release -q -p draft-cli -- discover --catalog data/sample-catalog.json --league data/leagues/espn-12tm-ppr-1k.json --drafts 500 --seed 42 2>/dev/null)"
  if [[ "$DISCOVER_RUN1" != "$DISCOVER_RUN2" ]]; then
    echo "FAIL: draft-cli discover is non-deterministic across identical --seed 42 runs!" >&2
    exit 1
  fi
  python3 - "$DISCOVER_RUN1" <<'PY'
import json
import math
import sys

report = json.loads(sys.argv[1])
assert report["leagueId"] == "espn-12tm-ppr-1k", f"Unexpected leagueId: {report['leagueId']}"
assert report["numTeams"] == 12
assert report["draftsSimulated"] == 500
assert report["seed"] == 42

waiver = report["calibratedWaiverPpg"]
assert isinstance(waiver, list) and len(waiver) == 6, f"Invalid calibratedWaiverPpg: {waiver}"
for idx, val in enumerate(waiver):
    assert isinstance(val, (int, float)) and math.isfinite(val) and val > 0.0, f"Invalid waiver_ppg[{idx}]={val}"

archs = report["winningBuildArchetypes"]
assert isinstance(archs, list) and 1 <= len(archs) <= 5, f"Invalid winningBuildArchetypes: {archs}"
for a in archs:
    assert isinstance(a["archetype"], str) and len(a["archetype"]) > 0
    assert a["count"] > 0 and a["sharePct"] > 0.0
    assert math.isfinite(a["meanExpectedLineupPts"]) and a["meanExpectedLineupPts"] > 0.0

flex = report["flexPosSplitPct"]
for pos in ("RB", "WR", "TE"):
    assert pos in flex and math.isfinite(flex[pos]) and flex[pos] >= 0.0, f"Invalid flexPosSplitPct[{pos}]"
flex_sum = flex["RB"] + flex["WR"] + flex["TE"]
assert abs(flex_sum - 100.0) <= 0.1, f"flexPosSplitPct does not sum to ~100%: {flex} (sum={flex_sum})"

mean_pts = report["meanSeasonLineupPts"]
p10 = report["p10Pts"]
p90 = report["p90Pts"]
assert all(math.isfinite(x) and x > 0.0 for x in (mean_pts, p10, p90))
assert p10 <= mean_pts <= p90, f"Invalid quantile ordering: p10={p10}, mean={mean_pts}, p90={p90}"

print(
    f"  OK: Deterministic 500-draft discovery verified (mean={mean_pts:.2f} PPG, "
    f"p10={p10:.2f}, p90={p90:.2f}, FLEX RB={flex['RB']:.1f}%/WR={flex['WR']:.1f}%/TE={flex['TE']:.1f}%, "
    f"top archetype={archs[0]['archetype']} @ {archs[0]['sharePct']:.1f}%)"
)
PY
fi

echo "========================================================"
echo " PASS: ${PHASE} verification gate succeeded cleanly!"
echo "========================================================"
