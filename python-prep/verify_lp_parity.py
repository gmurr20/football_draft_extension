#!/usr/bin/env python3
"""Offline LP parity verifier for Draft Copilot (`Phase 1` verification gate).

Independently formulates weekly lineup selection as an exact Linear Program
(via `PuLP` / CBC) for arbitrary `RosterSlots` (`qb, rb, wr, te, flex,
superflex, k, dst`) + non-zero `waiver_ppg[0..6]` padding + effective weekly
PPGs (including bye weeks and coupled handcuff `starter_id == OUT` substitutions).

Cross-checks the exact nested-flex greedy algorithm (and optionally Rust solver
outputs via `--rust-json <path>` or `draft-cli lineup-parity`) across:
  1. 12-team PPR (`1 QB / 2 RB / 2 WR / 1 TE / 1 FLEX / 1 K / 1 DST`)
  2. Half-PPR (`1 QB / 2 RB / 3 WR / 1 TE / 2 FLEX`)
  3. Superflex + TE Premium (`1 QB / 2 RB / 2 WR / 1 TE / 1 FLEX / 1 SUPERFLEX`)
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import random
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:
    import pulp
except ImportError as exc:  # pragma: no cover
    print(
        "FAIL: Python package 'pulp' is required for verify_lp_parity.py.\n"
        "Install with: pip3 install --user pulp",
        file=sys.stderr,
    )
    raise SystemExit(1) from exc


ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CATALOG_PATH = ROOT_DIR / "data" / "sample-catalog.json"
DEFAULT_LEAGUE_PATH = ROOT_DIR / "data" / "leagues" / "espn-12tm-ppr-1k.json"

POS_QB = 0
POS_RB = 1
POS_WR = 2
POS_TE = 3
POS_K = 4
POS_DST = 5
NUM_POSITIONS = 6

STRICT_SLOTS: Tuple[Tuple[str, int], ...] = (
    ("qb", POS_QB),
    ("rb", POS_RB),
    ("wr", POS_WR),
    ("te", POS_TE),
    ("k", POS_K),
    ("dst", POS_DST),
)

SLOT_ELIGIBILITY: Dict[str, Tuple[int, ...]] = {
    "qb": (POS_QB,),
    "rb": (POS_RB,),
    "wr": (POS_WR,),
    "te": (POS_TE,),
    "flex": (POS_RB, POS_WR, POS_TE),
    "superflex": (POS_QB, POS_RB, POS_WR, POS_TE),
    "k": (POS_K,),
    "dst": (POS_DST,),
}

DEFAULT_TOLERANCE = 1e-5
DEFAULT_CASES_PER_FORMAT = 60


@dataclass(frozen=True)
class RosterSlots:
    qb: int
    rb: int
    wr: int
    te: int
    flex: int
    superflex: int
    k: int
    dst: int
    bench: int = 0

    def as_slot_counts(self) -> Dict[str, int]:
        return {
            "qb": self.qb,
            "rb": self.rb,
            "wr": self.wr,
            "te": self.te,
            "flex": self.flex,
            "superflex": self.superflex,
            "k": self.k,
            "dst": self.dst,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "RosterSlots":
        return cls(
            qb=int(data.get("qb", 0)),
            rb=int(data.get("rb", 0)),
            wr=int(data.get("wr", 0)),
            te=int(data.get("te", 0)),
            flex=int(data.get("flex", 0)),
            superflex=int(data.get("superflex", 0)),
            k=int(data.get("k", 0)),
            dst=int(data.get("dst", 0)),
            bench=int(data.get("bench", 0)),
        )


@dataclass(frozen=True)
class EffectivePlayer:
    pos_id: int
    eff_ppg: float


@dataclass
class FormatSpec:
    name: str
    short_label: str
    slots: RosterSlots
    scoring: Dict[str, float]
    week_weights: List[float]


@dataclass
class ParitySummary:
    label: str
    cases: int
    weeks_checked: int
    handcuff_triggers: int
    bye_absences: int
    max_week_diff: float
    max_total_diff: float
    elapsed_s: float
    passed: bool


def score_raw_block(block: Dict[str, float], pos_id: int, s: Dict[str, float]) -> float:
    """Exact mirror of `crates/draft-sim-core/src/catalog.rs::score_raw_block`."""
    if pos_id == POS_RB:
        pos_rec_bonus = s["rec_rb_bonus"]
    elif pos_id == POS_WR:
        pos_rec_bonus = s["rec_wr_bonus"]
    elif pos_id == POS_TE:
        pos_rec_bonus = s["rec_te_bonus"]
    else:
        pos_rec_bonus = 0.0

    skill_pts = (
        block["pass_yds"] * s["pass_yd_pts"]
        + block["pass_td"] * s["pass_td_pts"]
        + block["interceptions"] * s["int_pts"]
        + block["rush_yds"] * s["rush_yd_pts"]
        + block["rush_td"] * s["rush_td_pts"]
        + block["rec"] * (s["rec_pts"] + pos_rec_bonus)
        + block["rec_yds"] * s["rec_yd_pts"]
        + block["rec_td"] * s["rec_td_pts"]
        + block["fumbles_lost"] * s["fumble_lost_pts"]
        + block.get("two_pt_conv", 0.0) * s["two_pt_conv_pts"]
    )

    if pos_id == POS_K:
        special_pts = (
            block.get("fg_0_39", 0.0) * s["fg_0_39_pts"]
            + block.get("fg_40_49", 0.0) * s["fg_40_49_pts"]
            + block.get("fg_50_plus", 0.0) * s["fg_50_plus_pts"]
            + block.get("xp_made", 0.0) * s["xp_made_pts"]
        )
    elif pos_id == POS_DST:
        special_pts = block.get("dst_base_ppg", 0.0) * s["dst_multiplier"]
    else:
        special_pts = 0.0

    return max(0.0, float(skill_pts + special_pts))


def compile_catalog_ppgs(
    players: Sequence[Dict[str, Any]], scoring: Dict[str, float]
) -> Tuple[List[float], List[float]]:
    base_ppg: List[float] = []
    contingent_ppg: List[float] = []
    for p in players:
        pos_id = int(p["pos_id"])
        base = score_raw_block(p["raw_stats"], pos_id, scoring)
        cont_block = p.get("contingent_stats")
        cont = score_raw_block(cont_block, pos_id, scoring) if cont_block is not None else base
        base_ppg.append(base)
        contingent_ppg.append(cont)
    return base_ppg, contingent_ppg


def estimate_waiver_ppg(
    players: Sequence[Dict[str, Any]], base_ppg: Sequence[float], slots: RosterSlots
) -> List[float]:
    """Calibrate positive waiver_ppg[0..6] from unrostered free agents in the catalog."""
    by_pos: List[List[float]] = [[] for _ in range(NUM_POSITIONS)]
    for p, ppg in zip(players, base_ppg):
        by_pos[int(p["pos_id"])].append(ppg)
    for arr in by_pos:
        arr.sort(reverse=True)

    # Approximate 12-team replacement rank per position based on format demand.
    qb_depth = 26 if slots.superflex > 0 else 17
    rb_depth = 38 + 6 * slots.flex
    wr_depth = 36 + 12 * max(0, slots.wr - 2) + 8 * slots.flex
    te_depth = 16
    k_depth = 13
    dst_depth = 13
    target_ranks = [qb_depth, rb_depth, wr_depth, te_depth, k_depth, dst_depth]

    waiver: List[float] = []
    for pos_id in range(NUM_POSITIONS):
        arr = by_pos[pos_id]
        if not arr:
            waiver.append(1.0)
            continue
        idx = min(target_ranks[pos_id], len(arr) - 1)
        waiver.append(max(1.0, round(arr[idx], 4)))
    return waiver


def compute_effective_week(
    roster_ids: Sequence[int],
    players: Sequence[Dict[str, Any]],
    base_ppg: Sequence[float],
    contingent_ppg: Sequence[float],
    week: int,
    active_map: Dict[int, bool],
) -> Tuple[List[EffectivePlayer], int, int]:
    """Construct effective weekly PPGs with bye weeks and coupled handcuff swaps."""
    result: List[EffectivePlayer] = []
    handcuff_triggers = 0
    bye_absences = 0

    for pid in roster_ids:
        p = players[pid]
        pos_id = int(p["pos_id"])
        bye_week = int(p["bye_week"])
        starter_id = int(p["starter_id"])

        if bye_week == week:
            bye_absences += 1
            eff = 0.0
        elif not active_map.get(pid, True):
            eff = 0.0
        elif starter_id >= 0 and not active_map.get(starter_id, True):
            handcuff_triggers += 1
            eff = float(contingent_ppg[pid])
        else:
            eff = float(base_ppg[pid])

        result.append(EffectivePlayer(pos_id=pos_id, eff_ppg=eff))

    return result, handcuff_triggers, bye_absences


def solve_greedy_week(
    roster: Sequence[EffectivePlayer],
    slots: RosterSlots,
    waiver_ppg: Sequence[float],
) -> float:
    """3-stage exact nested-flex greedy lineup solver (`DESIGN.md §3.3`)."""
    assert len(waiver_ppg) == NUM_POSITIONS
    used = [False] * len(roster)
    total = 0.0

    # Stage 1: Strict positional slots (QB, RB, WR, TE, K, DST)
    slot_counts = slots.as_slot_counts()
    for slot_name, pos_id in STRICT_SLOTS:
        req = slot_counts[slot_name]
        if req <= 0:
            continue
        floor = float(waiver_ppg[pos_id])
        eligible = [
            (p.eff_ppg, idx)
            for idx, p in enumerate(roster)
            if not used[idx] and p.pos_id == pos_id and p.eff_ppg > floor
        ]
        eligible.sort(key=lambda t: t[0], reverse=True)
        taken = eligible[:req]
        for score, idx in taken:
            used[idx] = True
            total += score
        total += (req - len(taken)) * floor

    # Stage 2: FLEX slots ({RB, WR, TE})
    flex_waiver = max(float(waiver_ppg[POS_RB]), float(waiver_ppg[POS_WR]), float(waiver_ppg[POS_TE]))
    if slots.flex > 0:
        eligible = [
            (p.eff_ppg, idx)
            for idx, p in enumerate(roster)
            if not used[idx] and p.pos_id in (POS_RB, POS_WR, POS_TE) and p.eff_ppg > flex_waiver
        ]
        eligible.sort(key=lambda t: t[0], reverse=True)
        taken = eligible[: slots.flex]
        for score, idx in taken:
            used[idx] = True
            total += score
        total += (slots.flex - len(taken)) * flex_waiver

    # Stage 3: SUPERFLEX slots ({QB, RB, WR, TE})
    sflex_waiver = max(float(waiver_ppg[POS_QB]), flex_waiver)
    if slots.superflex > 0:
        eligible = [
            (p.eff_ppg, idx)
            for idx, p in enumerate(roster)
            if not used[idx]
            and p.pos_id in (POS_QB, POS_RB, POS_WR, POS_TE)
            and p.eff_ppg > sflex_waiver
        ]
        eligible.sort(key=lambda t: t[0], reverse=True)
        taken = eligible[: slots.superflex]
        for score, idx in taken:
            used[idx] = True
            total += score
        total += (slots.superflex - len(taken)) * sflex_waiver

    return total


def solve_lp_multiweek(
    weeks: Sequence[Tuple[float, Sequence[EffectivePlayer]]],
    slots: RosterSlots,
    waiver_ppg: Sequence[float],
    solver: pulp.LpSolver,
) -> Tuple[float, List[float]]:
    """Independent PuLP Linear Program solving all weeks of a case simultaneously.

    Because the constraint matrix per week is a bipartite assignment network
    (totally unimodular), continuous bounds `0 <= x_{w,i,s} <= 1` yield an exact
    integer optimal lineup while running orders of magnitude faster than MILP.
    """
    prob = pulp.LpProblem("DraftCopilotWeeklyOptLineup", pulp.LpMaximize)
    active_slots = [(s, cnt) for s, cnt in slots.as_slot_counts().items() if cnt > 0]

    objective_terms: List[Any] = []
    week_expressions: List[List[Any]] = []
    assignment_vars: List[pulp.LpVariable] = []

    for w_idx, (weight, roster) in enumerate(weeks):
        w_terms: List[Any] = []
        player_slot_vars: Dict[int, List[pulp.LpVariable]] = {i: [] for i in range(len(roster))}
        slot_vars: Dict[str, List[pulp.LpVariable]] = {s: [] for s, _ in active_slots}

        for i, player in enumerate(roster):
            for s_name, _ in active_slots:
                if player.pos_id in SLOT_ELIGIBILITY[s_name]:
                    var = pulp.LpVariable(f"x_{w_idx}_{i}_{s_name}", lowBound=0.0, upBound=1.0)
                    player_slot_vars[i].append(var)
                    slot_vars[s_name].append(var)
                    assignment_vars.append(var)
                    w_terms.append(player.eff_ppg * var)

        for s_name, cap in active_slots:
            waiver_vars_for_slot: List[pulp.LpVariable] = []
            for pos_id in SLOT_ELIGIBILITY[s_name]:
                wvar = pulp.LpVariable(f"w_{w_idx}_{s_name}_{pos_id}", lowBound=0.0)
                waiver_vars_for_slot.append(wvar)
                w_terms.append(float(waiver_ppg[pos_id]) * wvar)

            prob += (
                pulp.lpSum(slot_vars[s_name]) + pulp.lpSum(waiver_vars_for_slot) == cap,
                f"slot_cap_{w_idx}_{s_name}",
            )

        for i, vars_i in player_slot_vars.items():
            if vars_i:
                prob += (pulp.lpSum(vars_i) <= 1.0, f"player_once_{w_idx}_{i}")

        week_expressions.append(w_terms)
        objective_terms.append(weight * pulp.lpSum(w_terms))

    prob += pulp.lpSum(objective_terms)
    status = prob.solve(solver)
    if pulp.LpStatus[status] != "Optimal":
        raise RuntimeError(f"PuLP LP solver did not reach Optimal status: {pulp.LpStatus[status]}")

    # Verify integrality of assignment variables (total unimodularity check).
    for var in assignment_vars:
        val = float(pulp.value(var))
        if min(abs(val), abs(val - 1.0)) > 1e-4:
            raise RuntimeError(f"Non-integral LP assignment variable {var.name}={val}")

    per_week_scores = [float(pulp.value(pulp.lpSum(terms))) for terms in week_expressions]
    total_score = float(pulp.value(prob.objective))
    return total_score, per_week_scores


def build_three_formats(base_league: Dict[str, Any]) -> List[FormatSpec]:
    base_scoring = dict(base_league["scoring"])
    week_weights = [float(w) for w in base_league["week_weights"]]

    ppr_slots = RosterSlots.from_dict(base_league["roster_slots"])

    half_ppr_scoring = copy.deepcopy(base_scoring)
    half_ppr_scoring["rec_pts"] = 0.5
    half_ppr_scoring["rec_rb_bonus"] = 0.0
    half_ppr_scoring["rec_wr_bonus"] = 0.0
    half_ppr_scoring["rec_te_bonus"] = 0.0
    half_ppr_slots = RosterSlots(qb=1, rb=2, wr=3, te=1, flex=2, superflex=0, k=0, dst=0, bench=7)

    sflex_tep_scoring = copy.deepcopy(base_scoring)
    sflex_tep_scoring["rec_pts"] = 1.0
    sflex_tep_scoring["rec_rb_bonus"] = 0.0
    sflex_tep_scoring["rec_wr_bonus"] = 0.0
    sflex_tep_scoring["rec_te_bonus"] = 0.5
    sflex_tep_slots = RosterSlots(qb=1, rb=2, wr=2, te=1, flex=1, superflex=1, k=0, dst=0, bench=8)

    return [
        FormatSpec(
            name="1QB/2RB/2WR/1TE/1FLEX/1K/1DST (PPR)",
            short_label="PPR Standard",
            slots=ppr_slots,
            scoring=base_scoring,
            week_weights=week_weights,
        ),
        FormatSpec(
            name="1QB/2RB/3WR/1TE/2FLEX (Half-PPR)",
            short_label="3WR/2FLEX Half-PPR",
            slots=half_ppr_slots,
            scoring=half_ppr_scoring,
            week_weights=week_weights,
        ),
        FormatSpec(
            name="1QB/2RB/2WR/1TE/1FLEX/1SFLEX (PPR + 0.5 TEP)",
            short_label="Superflex + TEP",
            slots=sflex_tep_slots,
            scoring=sflex_tep_scoring,
            week_weights=week_weights,
        ),
    ]


def verify_format(
    fmt: FormatSpec,
    players: Sequence[Dict[str, Any]],
    num_cases: int,
    tol: float,
    seed: int,
    solver: pulp.LpSolver,
) -> ParitySummary:
    t0 = time.perf_counter()
    rng = random.Random(seed)
    base_ppg, contingent_ppg = compile_catalog_ppgs(players, fmt.scoring)
    waiver_ppg = estimate_waiver_ppg(players, base_ppg, fmt.slots)

    all_ids = list(range(len(players)))
    handcuff_ids = [i for i, p in enumerate(players) if int(p["starter_id"]) >= 0]
    by_pos: List[List[int]] = [[] for _ in range(NUM_POSITIONS)]
    for i, p in enumerate(players):
        by_pos[int(p["pos_id"])].append(i)

    # Sample representative bye weeks + playoff-weighted weeks every case.
    candidate_weeks = [5, 6, 7, 10, 11, 14, 15, 16, 17]

    max_week_diff = 0.0
    max_total_diff = 0.0
    total_weeks_checked = 0
    total_handcuff_triggers = 0
    total_bye_absences = 0

    for case_idx in range(num_cases):
        if case_idx == 0:
            # Edge case 0: Empty roster (pure waiver padding)
            roster_ids: List[int] = []
        elif case_idx == 1:
            # Edge case 1: Coupled own-starter + handcuff + external lottery handcuff
            chosen: List[int] = []
            for hc in rng.sample(handcuff_ids, k=min(4, len(handcuff_ids))):
                chosen.append(hc)
                sid = int(players[hc]["starter_id"])
                if len(chosen) < 6 and sid not in chosen:
                    chosen.append(sid)
            for pos_id in (POS_QB, POS_RB, POS_WR, POS_TE, POS_K, POS_DST):
                if by_pos[pos_id]:
                    chosen.append(rng.choice(by_pos[pos_id][:24]))
            roster_ids = list(dict.fromkeys(chosen))
        elif case_idx == 2:
            # Edge case 2: Sub-waiver deep bench players mixed with elite starters
            roster_ids = list(
                dict.fromkeys(
                    rng.sample(all_ids[:30], k=3) + rng.sample(all_ids[-60:], k=12)
                )
            )
        else:
            roster_size = rng.randint(4, 18)
            roster_set = set(rng.sample(all_ids, k=min(roster_size, len(all_ids))))
            # Frequently inject a coupled handcuff (either with or without its starter)
            if handcuff_ids and rng.random() < 0.7:
                hc = rng.choice(handcuff_ids)
                roster_set.add(hc)
                if rng.random() < 0.5:
                    roster_set.add(int(players[hc]["starter_id"]))
            roster_ids = sorted(roster_set)

        selected_weeks = rng.sample(candidate_weeks, k=6)
        weeks_lp_input: List[Tuple[float, List[EffectivePlayer]]] = []
        greedy_week_scores: List[float] = []
        greedy_total = 0.0

        for week in selected_weeks:
            weight = fmt.week_weights[week - 1]
            active_map: Dict[int, bool] = {}
            # Draw injuries for rostered players and any starters linked to rostered handcuffs
            relevant_ids = set(roster_ids)
            for pid in roster_ids:
                sid = int(players[pid]["starter_id"])
                if sid >= 0:
                    relevant_ids.add(sid)
            for pid in relevant_ids:
                # Elevate injury probability slightly during tests to exercise both active/OUT paths
                out_prob = max(0.18, float(players[pid]["injury_prob"]) * 2.5)
                active_map[pid] = rng.random() >= out_prob

            eff_roster, hc_trig, bye_cnt = compute_effective_week(
                roster_ids, players, base_ppg, contingent_ppg, week, active_map
            )
            total_handcuff_triggers += hc_trig
            total_bye_absences += bye_cnt

            g_score = solve_greedy_week(eff_roster, fmt.slots, waiver_ppg)
            if not math.isfinite(g_score):
                raise AssertionError(f"Non-finite greedy score in {fmt.short_label} case {case_idx}")
            greedy_week_scores.append(g_score)
            greedy_total += weight * g_score
            weeks_lp_input.append((weight, eff_roster))

        lp_total, lp_week_scores = solve_lp_multiweek(weeks_lp_input, fmt.slots, waiver_ppg, solver)
        if not math.isfinite(lp_total):
            raise AssertionError(f"Non-finite LP score in {fmt.short_label} case {case_idx}")

        total_diff = abs(greedy_total - lp_total)
        max_total_diff = max(max_total_diff, total_diff)
        for g_w, lp_w in zip(greedy_week_scores, lp_week_scores):
            w_diff = abs(g_w - lp_w)
            max_week_diff = max(max_week_diff, w_diff)
            total_weeks_checked += 1
            if w_diff > tol:
                raise AssertionError(
                    f"Per-week LP parity mismatch in {fmt.short_label} case {case_idx}: "
                    f"greedy={g_w:.8f}, lp={lp_w:.8f}, diff={w_diff:.8e} > {tol}"
                )

        if total_diff > tol:
            raise AssertionError(
                f"Multi-week LP parity mismatch in {fmt.short_label} case {case_idx}: "
                f"greedy={greedy_total:.8f}, lp={lp_total:.8f}, diff={total_diff:.8e} > {tol}"
            )

    elapsed = time.perf_counter() - t0
    return ParitySummary(
        label=fmt.short_label,
        cases=num_cases,
        weeks_checked=total_weeks_checked,
        handcuff_triggers=total_handcuff_triggers,
        bye_absences=total_bye_absences,
        max_week_diff=max_week_diff,
        max_total_diff=max_total_diff,
        elapsed_s=elapsed,
        passed=(max_week_diff <= tol and max_total_diff <= tol),
    )


def _parse_effective_players(raw_players: Sequence[Dict[str, Any]], week: Optional[int]) -> List[EffectivePlayer]:
    out: List[EffectivePlayer] = []
    for p in raw_players:
        pos_id = int(p["pos_id"])
        if "eff_ppg" in p and p["eff_ppg"] is not None:
            eff = float(p["eff_ppg"])
        else:
            bye = int(p.get("bye_week", 0))
            is_active = bool(p.get("active", True))
            starter_active = bool(p.get("starter_active", True))
            if (week is not None and bye == week) or not is_active:
                eff = 0.0
            elif not starter_active and p.get("contingent_ppg") is not None:
                eff = float(p["contingent_ppg"])
            else:
                eff = float(p["base_ppg"])
        out.append(EffectivePlayer(pos_id=pos_id, eff_ppg=eff))
    return out


def verify_rust_json_payload(
    payload: Any,
    label: str,
    tol: float,
    solver: pulp.LpSolver,
) -> ParitySummary:
    """Verify Rust solver outputs piped via `--rust-json` or `draft-cli lineup-parity`."""
    t0 = time.perf_counter()
    cases = payload["cases"] if isinstance(payload, dict) and "cases" in payload else payload
    if not isinstance(cases, list) or not cases:
        raise ValueError("Rust JSON payload must be a non-empty list of cases or {'cases': [...]}")

    max_week_diff = 0.0
    max_total_diff = 0.0
    weeks_checked = 0

    for idx, case in enumerate(cases):
        case_name = case.get("name", f"case-{idx}")
        slots = RosterSlots.from_dict(case["roster_slots"])
        waiver_ppg = [float(x) for x in case["waiver_ppg"]]
        if len(waiver_ppg) != NUM_POSITIONS:
            raise ValueError(f"{case_name}: waiver_ppg must have length {NUM_POSITIONS}")

        if "weeks" in case:
            weeks_lp_input: List[Tuple[float, List[EffectivePlayer]]] = []
            rust_week_scores: List[Optional[float]] = []
            greedy_week_scores: List[float] = []
            greedy_total = 0.0
            for w_obj in case["weeks"]:
                w_num = w_obj.get("week")
                weight = float(w_obj.get("weight", 1.0))
                eff_roster = _parse_effective_players(w_obj["players"], w_num)
                g_score = solve_greedy_week(eff_roster, slots, waiver_ppg)
                greedy_week_scores.append(g_score)
                greedy_total += weight * g_score
                rust_week_scores.append(
                    float(w_obj["rust_score"]) if "rust_score" in w_obj and w_obj["rust_score"] is not None else None
                )
                weeks_lp_input.append((weight, eff_roster))

            lp_total, lp_week_scores = solve_lp_multiweek(weeks_lp_input, slots, waiver_ppg, solver)
            for g_w, lp_w, r_w in zip(greedy_week_scores, lp_week_scores, rust_week_scores):
                weeks_checked += 1
                diff_g = abs(g_w - lp_w)
                max_week_diff = max(max_week_diff, diff_g)
                if diff_g > tol:
                    raise AssertionError(f"{case_name}: greedy vs LP mismatch ({g_w} vs {lp_w})")
                if r_w is not None:
                    diff_r = abs(r_w - lp_w)
                    max_week_diff = max(max_week_diff, diff_r)
                    if diff_r > tol:
                        raise AssertionError(
                            f"{case_name}: Rust vs LP week mismatch ({r_w:.8f} vs {lp_w:.8f}, diff={diff_r:.8e})"
                        )

            rust_total = case.get("rust_total_score", case.get("rust_score"))
            if rust_total is not None:
                diff_rt = abs(float(rust_total) - lp_total)
                max_total_diff = max(max_total_diff, diff_rt)
                if diff_rt > tol:
                    raise AssertionError(
                        f"{case_name}: Rust vs LP total mismatch ({rust_total} vs {lp_total}, diff={diff_rt:.8e})"
                    )
            max_total_diff = max(max_total_diff, abs(greedy_total - lp_total))
        else:
            w_num = case.get("week")
            eff_roster = _parse_effective_players(case["players"], w_num)
            g_score = solve_greedy_week(eff_roster, slots, waiver_ppg)
            lp_total, lp_weeks = solve_lp_multiweek([(1.0, eff_roster)], slots, waiver_ppg, solver)
            lp_score = lp_weeks[0]
            weeks_checked += 1

            diff_g = abs(g_score - lp_score)
            max_week_diff = max(max_week_diff, diff_g)
            max_total_diff = max(max_total_diff, diff_g)
            if diff_g > tol:
                raise AssertionError(f"{case_name}: greedy vs LP mismatch ({g_score} vs {lp_score})")

            if "rust_score" in case and case["rust_score"] is not None:
                rust_score = float(case["rust_score"])
                if not math.isfinite(rust_score):
                    raise AssertionError(f"{case_name}: non-finite rust_score={rust_score}")
                diff_r = abs(rust_score - lp_score)
                max_week_diff = max(max_week_diff, diff_r)
                max_total_diff = max(max_total_diff, diff_r)
                if diff_r > tol:
                    raise AssertionError(
                        f"{case_name}: Rust vs LP mismatch (rust={rust_score:.8f}, lp={lp_score:.8f}, diff={diff_r:.8e})"
                    )

    elapsed = time.perf_counter() - t0
    return ParitySummary(
        label=label,
        cases=len(cases),
        weeks_checked=weeks_checked,
        handcuff_triggers=0,
        bye_absences=0,
        max_week_diff=max_week_diff,
        max_total_diff=max_total_diff,
        elapsed_s=elapsed,
        passed=(max_week_diff <= tol and max_total_diff <= tol),
    )


def maybe_run_draft_cli_parity(
    catalog_path: Path,
    tol: float,
    solver: pulp.LpSolver,
    explicit_bin: Optional[str],
) -> Optional[ParitySummary]:
    """Invoke `draft-cli lineup-parity` if available and verify its JSON output."""
    candidates: List[str] = []
    if explicit_bin:
        candidates.append(explicit_bin)
    else:
        for rel in ("target/release/draft-cli", "target/debug/draft-cli"):
            p = ROOT_DIR / rel
            if p.exists() and p.is_file():
                candidates.append(str(p))
        which_bin = shutil.which("draft-cli")
        if which_bin:
            candidates.append(which_bin)

    for bin_path in candidates:
        help_proc = subprocess.run(
            [bin_path, "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        if help_proc.returncode != 0 or "lineup-parity" not in help_proc.stdout:
            continue

        run_proc = subprocess.run(
            [bin_path, "lineup-parity", "--catalog", str(catalog_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        if run_proc.returncode != 0:
            raise RuntimeError(
                f"draft-cli lineup-parity failed (exit {run_proc.returncode}): {run_proc.stderr.strip()}"
            )
        payload = json.loads(run_proc.stdout)
        return verify_rust_json_payload(payload, "Rust draft-cli", tol, solver)

    if explicit_bin:
        raise RuntimeError(
            f"Requested --draft-cli '{explicit_bin}' does not expose a 'lineup-parity' subcommand."
        )
    return None


def print_summary_table(summaries: Sequence[ParitySummary], tol: float) -> None:
    print("PuLP Exact LP vs. Nested-Flex Greedy Parity Verification")
    print(f"Tolerance: {tol:.1e} | Solver: PuLP {pulp.__version__} (CBC)")
    header = (
        f"{'Suite':<22} {'Cases':>5} {'Weeks':>6} {'Cuffs':>6} {'Byes':>6} "
        f"{'MaxWeekDiff':>12} {'MaxTotDiff':>12} {'Time':>7} {'Status':>6}"
    )
    print("-" * len(header))
    print(header)
    print("-" * len(header))
    for s in summaries:
        status = "PASS" if s.passed else "FAIL"
        print(
            f"{s.label:<22} {s.cases:>5d} {s.weeks_checked:>6d} "
            f"{s.handcuff_triggers:>6d} {s.bye_absences:>6d} "
            f"{s.max_week_diff:>12.2e} {s.max_total_diff:>12.2e} "
            f"{s.elapsed_s:>6.2f}s {status:>6}"
        )
    print("-" * len(header))


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Verify exact nested-flex weekly lineup parity against a PuLP Linear Program."
    )
    parser.add_argument(
        "--catalog",
        type=Path,
        default=DEFAULT_CATALOG_PATH,
        help="Path to player catalog JSON (default: data/sample-catalog.json)",
    )
    parser.add_argument(
        "--league",
        type=Path,
        default=DEFAULT_LEAGUE_PATH,
        help="Path to base league format JSON (default: data/leagues/espn-12tm-ppr-1k.json)",
    )
    parser.add_argument(
        "--cases",
        type=int,
        default=DEFAULT_CASES_PER_FORMAT,
        help="Randomized multi-week test cases per format (default: 60, must be >= 50)",
    )
    parser.add_argument(
        "--tol",
        type=float,
        default=DEFAULT_TOLERANCE,
        help="Maximum allowed absolute score difference (default: 1e-5)",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=20260815,
        help="Deterministic PRNG seed for randomized test cases",
    )
    parser.add_argument(
        "--rust-json",
        type=str,
        default=None,
        help="Path to JSON file (or '-' for stdin) with Rust solver outputs to verify against PuLP",
    )
    parser.add_argument(
        "--draft-cli",
        type=str,
        default=None,
        help="Explicit path to draft-cli binary supporting `lineup-parity` subcommand",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    solver = pulp.PULP_CBC_CMD(msg=False)
    summaries: List[ParitySummary] = []

    if args.rust_json is not None:
        raw_text = sys.stdin.read() if args.rust_json == "-" else Path(args.rust_json).read_text(encoding="utf-8")
        payload = json.loads(raw_text)
        summaries.append(verify_rust_json_payload(payload, "Rust JSON Parity", args.tol, solver))
        print_summary_table(summaries, args.tol)
        return 0 if all(s.passed for s in summaries) else 1

    if args.cases < 50:
        print("FAIL: --cases must be >= 50 per Phase 1 verification gate.", file=sys.stderr)
        return 1

    catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
    base_league = json.loads(args.league.read_text(encoding="utf-8"))
    players = catalog["players"]

    formats = build_three_formats(base_league)
    for idx, fmt in enumerate(formats):
        summary = verify_format(
            fmt=fmt,
            players=players,
            num_cases=args.cases,
            tol=args.tol,
            seed=args.seed + idx * 10_007,
            solver=solver,
        )
        summaries.append(summary)

    cli_summary = maybe_run_draft_cli_parity(args.catalog, args.tol, solver, args.draft_cli)
    if cli_summary is not None:
        summaries.append(cli_summary)

    print_summary_table(summaries, args.tol)
    if not all(s.passed for s in summaries):
        return 1

    total_cases = sum(s.cases for s in summaries)
    total_weeks = sum(s.weeks_checked for s in summaries)
    print(f"PASS: Verified {total_cases} cases ({total_weeks} weekly lineups) within {args.tol:.1e} of PuLP LP optimum.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
