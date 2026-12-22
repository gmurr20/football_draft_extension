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

if [[ "$PHASE" == "phase1" ]]; then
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

echo "========================================================"
echo " PASS: ${PHASE} verification gate succeeded cleanly!"
echo "========================================================"
