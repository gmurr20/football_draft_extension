#!/usr/bin/env python3
"""Offline catalog builder for Draft Copilot.

Generates a normalized raw-weekly-stat player catalog (`data/sample-catalog.json`
and `extension/public/data/default-catalog.json`) containing >=250 NFL fantasy
players across QB, RB, WR, TE, K, and DST with bye weeks, external IDs,
coupled handcuff `starter_id` links, `contingent_stats`, and `ceiling_stats`.

Can also ingest an external raw CSV/JSON projection feed via `--input`.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any


NFL_TEAMS_BYES: list[tuple[str, int]] = [
    ("KC", 5), ("LAC", 7), ("PHI", 10), ("TEN", 9),
    ("DET", 6), ("CIN", 6), ("MIA", 6), ("MIN", 6),
    ("BUF", 7), ("CHI", 7),
    ("HOU", 8), ("NO", 8), ("PIT", 9), ("SF", 8),
    ("CLE", 9), ("GB", 10), ("JAX", 10), ("TB", 10),
    ("ATL", 11), ("LAR", 11), ("NE", 11), ("SEA", 11),
    ("CAR", 12), ("DEN", 12), ("NYG", 12), ("WAS", 12),
    ("BAL", 13), ("IND", 13), ("LV", 13), ("NYJ", 13),
    ("ARI", 14), ("DAL", 14),
]

TEAM_BYE_MAP: dict[str, int] = dict(NFL_TEAMS_BYES)


def zero_stats() -> dict[str, float]:
    return {
        "pass_yds": 0.0,
        "pass_td": 0.0,
        "interceptions": 0.0,
        "rush_yds": 0.0,
        "rush_td": 0.0,
        "rec": 0.0,
        "rec_yds": 0.0,
        "rec_td": 0.0,
        "fumbles_lost": 0.0,
        "two_pt_conv": 0.0,
        "fg_0_39": 0.0,
        "fg_40_49": 0.0,
        "fg_50_plus": 0.0,
        "xp_made": 0.0,
        "dst_base_ppg": 0.0,
    }


def round_stats(stats: dict[str, float]) -> dict[str, float]:
    return {k: round(float(v), 3) for k, v in stats.items()}


def scale_stats(stats: dict[str, float], factor: float) -> dict[str, float]:
    out = dict(stats)
    for k in (
        "pass_yds", "pass_td", "rush_yds", "rush_td",
        "rec", "rec_yds", "rec_td", "two_pt_conv",
        "fg_0_39", "fg_40_49", "fg_50_plus", "xp_made", "dst_base_ppg",
    ):
        out[k] = out[k] * factor
    return round_stats(out)


def build_baseline_players() -> list[dict[str, Any]]:
    # Curated realistic NFL fantasy pool: 36 QBs, 76 RBs (with coupled handcuffs),
    # 96 WRs, 36 TEs, 16 Ks, 16 DSTs = 276 players.
    qbs = [
        ("Josh Allen", "BUF", 238.0, 1.78, 0.58, 34.5, 0.62, 20.5),
        ("Lamar Jackson", "BAL", 228.0, 1.72, 0.45, 48.0, 0.34, 22.0),
        ("Jayden Daniels", "WAS", 224.0, 1.55, 0.50, 44.0, 0.36, 28.5),
        ("Jalen Hurts", "PHI", 212.0, 1.38, 0.52, 36.5, 0.68, 31.0),
        ("Joe Burrow", "CIN", 278.0, 2.08, 0.55, 11.5, 0.12, 39.0),
        ("Patrick Mahomes", "KC", 264.0, 1.88, 0.58, 18.5, 0.14, 46.0),
        ("C.J. Stroud", "HOU", 258.0, 1.74, 0.52, 12.0, 0.10, 64.0),
        ("Kyler Murray", "ARI", 222.0, 1.44, 0.56, 33.0, 0.28, 68.0),
        ("Baker Mayfield", "TB", 254.0, 1.82, 0.64, 15.0, 0.14, 74.0),
        ("Bo Nix", "DEN", 232.0, 1.58, 0.58, 26.5, 0.24, 79.0),
        ("Jordan Love", "GB", 252.0, 1.78, 0.62, 11.0, 0.10, 83.0),
        ("Brock Purdy", "SF", 255.0, 1.72, 0.58, 16.5, 0.15, 86.0),
        ("Jared Goff", "DET", 262.0, 1.80, 0.56, 4.0, 0.05, 94.0),
        ("Dak Prescott", "DAL", 258.0, 1.74, 0.60, 10.5, 0.10, 99.0),
        ("Caleb Williams", "CHI", 238.0, 1.56, 0.58, 24.5, 0.18, 104.0),
        ("Drake Maye", "NE", 224.0, 1.46, 0.62, 28.0, 0.22, 112.0),
        ("Justin Herbert", "LAC", 248.0, 1.66, 0.48, 16.0, 0.13, 116.0),
        ("Trevor Lawrence", "JAX", 242.0, 1.56, 0.60, 17.5, 0.16, 124.0),
        ("Tua Tagovailoa", "MIA", 254.0, 1.64, 0.58, 4.5, 0.04, 131.0),
        ("Matthew Stafford", "LAR", 252.0, 1.62, 0.58, 3.0, 0.03, 139.0),
        ("Sam Darnold", "SEA", 238.0, 1.54, 0.64, 12.0, 0.10, 146.0),
        ("J.J. McCarthy", "MIN", 228.0, 1.50, 0.62, 19.0, 0.16, 151.0),
        ("Anthony Richardson", "IND", 184.0, 1.12, 0.68, 41.0, 0.42, 156.0),
        ("Geno Smith", "LV", 241.0, 1.46, 0.62, 13.5, 0.10, 164.0),
        ("Michael Penix Jr.", "ATL", 236.0, 1.50, 0.62, 9.5, 0.08, 169.0),
        ("Bryce Young", "CAR", 218.0, 1.38, 0.58, 16.5, 0.14, 175.0),
        ("Cam Ward", "TEN", 222.0, 1.40, 0.68, 18.0, 0.16, 182.0),
        ("Aaron Rodgers", "PIT", 226.0, 1.48, 0.54, 5.0, 0.04, 189.0),
        ("Justin Fields", "NYJ", 182.0, 1.08, 0.58, 42.0, 0.34, 194.0),
        ("Russell Wilson", "NYG", 214.0, 1.34, 0.54, 13.0, 0.10, 206.0),
        ("Derek Carr", "NO", 222.0, 1.36, 0.54, 5.5, 0.04, 214.0),
        ("Joe Flacco", "CLE", 228.0, 1.38, 0.72, 3.0, 0.02, 226.0),
        ("Jaxson Dart", "NYG", 198.0, 1.22, 0.66, 22.0, 0.18, 234.0),
        ("Shedeur Sanders", "CLE", 206.0, 1.26, 0.62, 11.0, 0.09, 241.0),
        ("Kirk Cousins", "ATL", 216.0, 1.34, 0.58, 3.0, 0.02, 249.0),
        ("Daniel Jones", "IND", 194.0, 1.12, 0.60, 24.0, 0.18, 256.0),
    ]

    # Starter RBs: (name, team, rush_yds, rush_td, rec, rec_yds, rec_td, adp, inj_prob)
    starter_rbs = [
        ("Bijan Robinson", "ATL", 82.5, 0.68, 4.3, 33.5, 0.22, 2.1, 0.07),
        ("Saquon Barkley", "PHI", 92.0, 0.74, 2.8, 22.5, 0.15, 3.0, 0.09),
        ("Jahmyr Gibbs", "DET", 74.0, 0.72, 4.2, 34.0, 0.24, 4.2, 0.07),
        ("Christian McCaffrey", "SF", 76.5, 0.66, 4.6, 37.5, 0.25, 7.5, 0.14),
        ("De'Von Achane", "MIA", 62.0, 0.56, 4.7, 36.5, 0.26, 11.5, 0.11),
        ("Derrick Henry", "BAL", 94.0, 0.86, 1.2, 10.0, 0.06, 12.8, 0.08),
        ("Ashton Jeanty", "LV", 78.0, 0.62, 3.5, 26.5, 0.16, 13.5, 0.07),
        ("Jonathan Taylor", "IND", 84.5, 0.70, 2.1, 16.0, 0.09, 16.5, 0.10),
        ("Josh Jacobs", "GB", 77.5, 0.68, 2.6, 20.0, 0.11, 18.5, 0.08),
        ("Bucky Irving", "TB", 68.5, 0.54, 3.4, 26.5, 0.14, 21.0, 0.08),
        ("Kyren Williams", "LAR", 75.0, 0.72, 2.3, 16.5, 0.11, 23.5, 0.09),
        ("Breece Hall", "NYJ", 66.5, 0.50, 4.1, 31.5, 0.18, 25.0, 0.09),
        ("Chase Brown", "CIN", 65.0, 0.52, 3.6, 26.5, 0.16, 27.5, 0.08),
        ("James Cook", "BUF", 66.0, 0.60, 2.6, 21.0, 0.15, 32.0, 0.07),
        ("Kenneth Walker III", "SEA", 67.5, 0.56, 2.8, 21.0, 0.11, 38.0, 0.12),
        ("Alvin Kamara", "NO", 56.0, 0.44, 4.5, 33.5, 0.16, 41.0, 0.10),
        ("Joe Mixon", "HOU", 71.0, 0.62, 2.5, 19.0, 0.11, 43.5, 0.10),
        ("Chuba Hubbard", "CAR", 68.0, 0.52, 2.7, 19.0, 0.10, 47.0, 0.08),
        ("James Conner", "ARI", 66.5, 0.56, 2.6, 20.0, 0.10, 51.0, 0.13),
        ("Omarion Hampton", "LAC", 64.0, 0.54, 2.4, 18.0, 0.10, 53.0, 0.07),
        ("David Montgomery", "DET", 55.0, 0.62, 2.0, 15.5, 0.08, 56.0, 0.09),
        ("Aaron Jones", "MIN", 58.5, 0.44, 3.0, 23.0, 0.12, 61.0, 0.12),
        ("D'Andre Swift", "CHI", 57.5, 0.42, 3.0, 22.5, 0.11, 65.0, 0.09),
        ("Tony Pollard", "TEN", 61.0, 0.44, 2.7, 19.5, 0.09, 70.0, 0.09),
        ("Isiah Pacheco", "KC", 60.5, 0.48, 2.1, 15.0, 0.08, 72.0, 0.11),
        ("RJ Harvey", "DEN", 56.0, 0.46, 2.6, 19.5, 0.10, 76.0, 0.08),
        ("TreVeyon Henderson", "NE", 53.5, 0.42, 3.1, 24.0, 0.13, 78.0, 0.08),
        ("Brian Robinson Jr.", "WAS", 58.0, 0.48, 1.8, 13.5, 0.07, 84.0, 0.09),
        ("Tyrone Tracy Jr.", "NYG", 56.0, 0.40, 2.6, 19.0, 0.09, 88.0, 0.08),
        ("Kaleb Johnson", "PIT", 57.5, 0.46, 1.9, 14.0, 0.07, 91.0, 0.07),
        ("Travis Etienne Jr.", "JAX", 51.0, 0.38, 2.9, 21.5, 0.10, 96.0, 0.10),
        ("Quinshon Judkins", "CLE", 56.5, 0.45, 1.8, 13.0, 0.07, 98.0, 0.08),
        ("Javonte Williams", "DAL", 51.5, 0.40, 2.5, 17.5, 0.08, 106.0, 0.10),
    ]

    # Coupled handcuff & depth RBs referencing starter name -> contingent boost!
    # (name, team, starter_name_or_none, base_ry, base_rtd, base_rec, base_recy,
    #  cont_ry, cont_rtd, cont_rec, cont_recy, adp, breakout_prob)
    handcuff_rbs = [
        ("Zach Charbonnet", "SEA", "Kenneth Walker III", 31.0, 0.28, 2.1, 15.5, 74.0, 0.66, 3.8, 28.5, 102.0, 0.28),
        ("Jordan Mason", "MIN", "Aaron Jones", 36.0, 0.30, 1.2, 9.0, 78.0, 0.64, 2.1, 16.0, 105.0, 0.26),
        ("Trey Benson", "ARI", "James Conner", 30.5, 0.24, 1.5, 11.5, 73.0, 0.60, 2.9, 22.0, 109.0, 0.32),
        ("Tyler Allgeier", "ATL", "Bijan Robinson", 32.0, 0.26, 1.1, 8.5, 76.0, 0.64, 2.4, 18.0, 115.0, 0.22),
        ("Isaac Guerendo", "SF", "Christian McCaffrey", 24.0, 0.22, 1.4, 11.0, 75.0, 0.64, 3.6, 28.0, 118.0, 0.34),
        ("Braelon Allen", "NYJ", "Breece Hall", 28.5, 0.26, 1.3, 9.5, 72.0, 0.60, 2.8, 21.0, 121.0, 0.30),
        ("Rachaad White", "TB", "Bucky Irving", 29.0, 0.22, 2.8, 21.5, 64.0, 0.50, 4.4, 34.0, 123.0, 0.20),
        ("Jaylen Warren", "PIT", "Kaleb Johnson", 35.0, 0.24, 2.9, 22.0, 65.0, 0.50, 4.2, 32.0, 108.0, 0.24),
        ("Blake Corum", "LAR", "Kyren Williams", 23.0, 0.22, 1.1, 8.0, 72.0, 0.66, 2.4, 17.5, 127.0, 0.31),
        ("Tank Bigsby", "JAX", "Travis Etienne Jr.", 38.0, 0.32, 1.0, 7.0, 71.0, 0.60, 1.9, 13.5, 129.0, 0.27),
        ("Ray Davis", "BUF", "James Cook", 25.5, 0.24, 1.2, 9.0, 70.0, 0.62, 2.5, 19.0, 133.0, 0.28),
        ("Jaylen Wright", "MIA", "De'Von Achane", 24.5, 0.20, 1.3, 10.0, 68.0, 0.56, 3.2, 25.0, 136.0, 0.33),
        ("Rhamondre Stevenson", "NE", "TreVeyon Henderson", 41.0, 0.34, 2.0, 14.5, 69.0, 0.58, 3.1, 23.0, 114.0, 0.19),
        ("Najee Harris", "LAC", "Omarion Hampton", 40.0, 0.32, 1.8, 13.0, 68.0, 0.56, 2.7, 19.5, 119.0, 0.18),
        ("Austin Ekeler", "WAS", "Brian Robinson Jr.", 24.0, 0.18, 3.1, 24.5, 48.0, 0.38, 4.5, 35.0, 138.0, 0.16),
        ("Tyjae Spears", "TEN", "Tony Pollard", 30.0, 0.22, 2.5, 19.0, 64.0, 0.48, 3.9, 29.5, 140.0, 0.27),
        ("Will Shipley", "PHI", "Saquon Barkley", 18.0, 0.14, 1.1, 8.5, 68.0, 0.56, 3.0, 23.0, 154.0, 0.26),
        ("MarShawn Lloyd", "GB", "Josh Jacobs", 20.0, 0.16, 1.2, 9.5, 67.0, 0.54, 2.8, 21.5, 157.0, 0.29),
        ("Cam Skattebo", "NYG", "Tyrone Tracy Jr.", 27.0, 0.24, 1.8, 13.5, 64.0, 0.54, 3.1, 23.5, 148.0, 0.30),
        ("Bhayshul Tuten", "JAX", "Travis Etienne Jr.", 22.0, 0.18, 1.3, 10.0, 62.0, 0.50, 2.5, 19.0, 161.0, 0.29),
        ("Rico Dowdle", "CAR", "Chuba Hubbard", 25.0, 0.18, 1.5, 11.0, 65.0, 0.50, 2.8, 20.5, 165.0, 0.21),
        ("Kendre Miller", "NO", "Alvin Kamara", 21.0, 0.17, 1.3, 9.5, 63.0, 0.50, 2.7, 20.0, 170.0, 0.25),
        ("Roschon Johnson", "CHI", "D'Andre Swift", 22.5, 0.22, 1.2, 8.5, 61.0, 0.52, 2.4, 17.5, 174.0, 0.22),
        ("Keaton Mitchell", "BAL", "Derrick Henry", 21.5, 0.18, 1.1, 8.5, 64.0, 0.52, 2.3, 18.0, 178.0, 0.26),
        ("Kareem Hunt", "KC", "Isiah Pacheco", 26.0, 0.26, 1.4, 10.0, 61.0, 0.56, 2.5, 18.0, 181.0, 0.16),
        ("Zack Moss", "CIN", "Chase Brown", 21.0, 0.20, 1.2, 8.5, 58.0, 0.50, 2.4, 17.5, 185.0, 0.16),
        ("DJ Giddens", "IND", "Jonathan Taylor", 17.5, 0.14, 1.0, 7.5, 65.0, 0.54, 2.2, 16.5, 190.0, 0.27),
        ("Jerome Ford", "CLE", "Quinshon Judkins", 25.0, 0.18, 2.0, 15.0, 58.0, 0.44, 3.3, 24.5, 187.0, 0.19),
        ("Jaydon Blue", "DAL", "Javonte Williams", 22.0, 0.17, 1.8, 14.0, 59.0, 0.46, 3.2, 24.5, 166.0, 0.31),
        ("J.K. Dobbins", "DEN", "RJ Harvey", 32.0, 0.26, 1.5, 11.0, 63.0, 0.52, 2.5, 18.5, 143.0, 0.22),
        ("Nick Chubb", "HOU", "Joe Mixon", 26.0, 0.24, 0.8, 6.0, 62.0, 0.54, 1.5, 11.0, 172.0, 0.20),
        ("Dameon Pierce", "HOU", "Joe Mixon", 14.0, 0.12, 0.6, 4.5, 54.0, 0.44, 1.4, 10.0, 224.0, 0.17),
        ("Sean Tucker", "TB", "Bucky Irving", 16.0, 0.14, 0.9, 7.0, 58.0, 0.46, 2.2, 17.0, 212.0, 0.24),
        ("Justice Hill", "BAL", "Derrick Henry", 16.5, 0.12, 2.1, 16.5, 42.0, 0.32, 3.8, 29.5, 198.0, 0.17),
        ("Audric Estime", "DEN", "RJ Harvey", 17.0, 0.15, 0.8, 6.0, 55.0, 0.46, 1.7, 12.5, 219.0, 0.21),
        ("Kimani Vidal", "LAC", "Omarion Hampton", 15.0, 0.12, 1.1, 8.0, 53.0, 0.42, 2.4, 18.0, 228.0, 0.20),
        ("Dylan Sampson", "CLE", "Quinshon Judkins", 18.5, 0.15, 1.3, 9.5, 57.0, 0.45, 2.6, 19.0, 204.0, 0.26),
        ("Devin Singletary", "NYG", "Tyrone Tracy Jr.", 18.0, 0.14, 1.1, 8.0, 52.0, 0.40, 2.3, 16.5, 232.0, 0.14),
        ("Raheem Mostert", "LV", "Ashton Jeanty", 19.0, 0.16, 1.0, 7.5, 54.0, 0.45, 2.0, 15.0, 216.0, 0.15),
        ("Isaiah Davis", "NYJ", "Breece Hall", 14.5, 0.12, 0.9, 6.5, 51.0, 0.40, 2.1, 15.5, 239.0, 0.20),
        ("manuel Wilson", "GB", "Josh Jacobs", 15.0, 0.12, 0.9, 6.5, 52.0, 0.41, 2.0, 14.5, 244.0, 0.18),
        ("Tahj Brooks", "CIN", "Chase Brown", 16.0, 0.14, 1.0, 7.5, 55.0, 0.45, 2.3, 17.0, 221.0, 0.23),
        ("Ollie Gordon II", "MIA", "De'Von Achane", 17.0, 0.16, 0.9, 6.5, 54.0, 0.48, 1.9, 14.0, 229.0, 0.23),
    ]
    # Fix typo in Emanuel Wilson cleanly
    handcuff_rbs = [
        ("Emanuel Wilson", *rest) if name == "manuel Wilson" else (name, *rest)
        for name, *rest in handcuff_rbs
    ]

    # WRs: (name, team, rec, rec_yds, rec_td, rush_yds, rush_td, adp, breakout_prob)
    wrs = [
        ("Ja'Marr Chase", "CIN", 6.9, 94.0, 0.74, 1.8, 0.02, 1.2, 0.24),
        ("Justin Jefferson", "MIN", 6.5, 92.5, 0.64, 1.2, 0.01, 3.8, 0.22),
        ("CeeDee Lamb", "DAL", 6.8, 88.5, 0.62, 4.2, 0.04, 5.1, 0.22),
        ("Puka Nacua", "LAR", 6.7, 87.0, 0.54, 3.5, 0.03, 6.8, 0.24),
        ("Amon-Ra St. Brown", "DET", 6.9, 82.5, 0.60, 1.5, 0.02, 8.2, 0.20),
        ("Malik Nabers", "NYG", 6.6, 83.0, 0.56, 2.5, 0.02, 9.4, 0.28),
        ("Nico Collins", "HOU", 5.8, 84.5, 0.60, 0.8, 0.01, 10.6, 0.25),
        ("Brian Thomas Jr.", "JAX", 5.6, 81.0, 0.58, 2.2, 0.02, 14.2, 0.29),
        ("Drake London", "ATL", 6.1, 79.5, 0.56, 0.5, 0.00, 15.8, 0.25),
        ("A.J. Brown", "PHI", 5.5, 81.5, 0.56, 0.5, 0.00, 17.5, 0.20),
        ("Ladd McConkey", "LAC", 5.9, 76.5, 0.50, 1.8, 0.01, 20.0, 0.27),
        ("Jaxon Smith-Njigba", "SEA", 6.0, 74.5, 0.48, 1.2, 0.01, 24.5, 0.26),
        ("Tee Higgins", "CIN", 5.3, 73.5, 0.56, 0.4, 0.00, 26.5, 0.23),
        ("Tyreek Hill", "MIA", 5.6, 75.0, 0.50, 3.0, 0.03, 28.0, 0.21),
        ("Garrett Wilson", "NYJ", 5.8, 72.5, 0.46, 1.5, 0.01, 29.5, 0.24),
        ("Terry McLaurin", "WAS", 5.1, 72.0, 0.54, 1.0, 0.01, 33.5, 0.20),
        ("Mike Evans", "TB", 4.9, 71.5, 0.60, 0.2, 0.00, 35.0, 0.19),
        ("Davante Adams", "LAR", 5.5, 70.0, 0.52, 0.2, 0.00, 36.5, 0.19),
        ("Marvin Harrison Jr.", "ARI", 5.2, 71.0, 0.52, 0.8, 0.01, 37.5, 0.31),
        ("DJ Moore", "CHI", 5.5, 68.5, 0.44, 3.2, 0.02, 42.0, 0.22),
        ("Rashee Rice", "KC", 5.9, 69.5, 0.48, 1.0, 0.01, 44.5, 0.28),
        ("DK Metcalf", "PIT", 4.8, 69.0, 0.48, 0.5, 0.00, 46.5, 0.22),
        ("Courtland Sutton", "DEN", 5.0, 67.5, 0.48, 0.3, 0.00, 49.0, 0.20),
        ("DeVonta Smith", "PHI", 5.2, 67.0, 0.45, 0.6, 0.00, 50.5, 0.21),
        ("Xavier Worthy", "KC", 4.8, 64.5, 0.46, 5.5, 0.06, 52.5, 0.30),
        ("Tetairoa McMillan", "CAR", 5.1, 66.5, 0.45, 0.5, 0.00, 54.5, 0.32),
        ("Zay Flowers", "BAL", 5.2, 65.5, 0.40, 3.8, 0.03, 57.5, 0.25),
        ("Jameson Williams", "DET", 4.3, 66.0, 0.46, 4.2, 0.04, 59.0, 0.29),
        ("Jaylen Waddle", "MIA", 5.0, 65.0, 0.40, 1.5, 0.01, 62.0, 0.25),
        ("Calvin Ridley", "TEN", 4.7, 64.5, 0.40, 1.8, 0.01, 66.0, 0.21),
        ("Chris Olave", "NO", 5.1, 65.5, 0.38, 0.8, 0.00, 67.5, 0.24),
        ("Travis Hunter", "JAX", 4.8, 63.0, 0.44, 1.5, 0.02, 69.5, 0.34),
        ("George Pickens", "DAL", 4.5, 65.0, 0.42, 0.6, 0.00, 71.0, 0.27),
        ("Jerry Jeudy", "CLE", 5.0, 64.0, 0.36, 0.5, 0.00, 73.5, 0.21),
        ("Chris Godwin", "TB", 5.3, 63.0, 0.40, 0.8, 0.01, 75.5, 0.22),
        ("Rome Odunze", "CHI", 4.7, 62.5, 0.42, 0.9, 0.01, 77.5, 0.32),
        ("Jakobi Meyers", "LV", 5.1, 61.0, 0.36, 0.8, 0.01, 80.5, 0.19),
        ("Jauan Jennings", "SF", 4.8, 61.5, 0.40, 0.4, 0.00, 82.0, 0.23),
        ("Jordan Addison", "MIN", 4.4, 60.5, 0.44, 1.2, 0.01, 85.0, 0.25),
        ("Ricky Pearsall", "SF", 4.5, 59.5, 0.38, 1.8, 0.01, 87.5, 0.31),
        ("Stefon Diggs", "NE", 4.9, 58.0, 0.36, 0.4, 0.00, 90.0, 0.20),
        ("Khalil Shakir", "BUF", 4.9, 58.5, 0.34, 1.5, 0.01, 92.5, 0.22),
        ("Jayden Reed", "GB", 4.4, 57.5, 0.38, 6.2, 0.05, 95.0, 0.26),
        ("Cooper Kupp", "SEA", 4.8, 56.5, 0.36, 0.5, 0.00, 97.5, 0.18),
        ("Josh Downs", "IND", 4.8, 56.5, 0.34, 1.0, 0.01, 100.5, 0.25),
        ("Emeka Egbuka", "TB", 4.4, 55.5, 0.35, 1.2, 0.01, 103.0, 0.30),
        ("Matthew Golden", "GB", 4.2, 56.0, 0.36, 2.0, 0.02, 107.0, 0.32),
        ("Deebo Samuel", "WAS", 4.3, 53.5, 0.32, 8.5, 0.08, 110.0, 0.21),
        ("Michael Pittman Jr.", "IND", 4.6, 55.0, 0.32, 0.3, 0.00, 113.0, 0.21),
        ("Keon Coleman", "BUF", 3.9, 54.5, 0.38, 0.6, 0.00, 117.0, 0.29),
        ("Darnell Mooney", "ATL", 4.1, 55.0, 0.34, 1.0, 0.01, 120.0, 0.21),
        ("Brandon Aiyuk", "SF", 4.2, 56.5, 0.34, 0.4, 0.00, 122.0, 0.24),
        ("Rashid Shaheed", "NO", 3.7, 54.5, 0.34, 3.2, 0.02, 125.5, 0.26),
        ("Christian Kirk", "HOU", 4.4, 52.0, 0.30, 0.8, 0.00, 128.0, 0.20),
        ("Luther Burden III", "CHI", 4.0, 51.0, 0.32, 3.0, 0.02, 132.0, 0.30),
        ("Cedric Tillman", "CLE", 3.9, 50.5, 0.32, 0.4, 0.00, 135.0, 0.26),
        ("Marvin Mims Jr.", "DEN", 3.5, 49.0, 0.32, 3.5, 0.02, 137.0, 0.28),
        ("Tre Harris", "LAC", 3.8, 50.0, 0.33, 0.4, 0.00, 141.0, 0.28),
        ("Rashod Bateman", "BAL", 3.6, 49.5, 0.34, 0.3, 0.00, 144.0, 0.23),
        ("Marquise Brown", "KC", 3.9, 48.5, 0.30, 0.8, 0.00, 147.0, 0.22),
        ("Wan'Dale Robinson", "NYG", 4.7, 44.5, 0.24, 1.5, 0.01, 150.0, 0.20),
        ("Romeo Doubs", "GB", 3.8, 47.5, 0.33, 0.2, 0.00, 152.0, 0.21),
        ("Quentin Johnston", "LAC", 3.6, 47.5, 0.34, 0.8, 0.01, 155.0, 0.24),
        ("Xavier Legette", "CAR", 3.8, 47.0, 0.30, 1.5, 0.01, 158.0, 0.26),
        ("Jalen McMillan", "TB", 3.5, 46.0, 0.32, 0.8, 0.01, 160.0, 0.25),
        ("Kyle Williams", "NE", 3.7, 47.0, 0.30, 1.2, 0.01, 163.0, 0.29),
        ("Jack Bech", "LV", 3.7, 46.0, 0.28, 0.6, 0.00, 167.0, 0.26),
        ("Jayden Higgins", "HOU", 3.6, 46.5, 0.30, 0.4, 0.00, 168.0, 0.28),
        ("Adam Thielen", "CAR", 4.0, 45.0, 0.28, 0.2, 0.00, 171.0, 0.14),
        ("DeMario Douglas", "NE", 4.2, 44.5, 0.24, 1.8, 0.01, 173.0, 0.22),
        ("Keenan Allen", "LAC", 4.1, 44.0, 0.28, 0.2, 0.00, 176.0, 0.16),
        ("DeAndre Hopkins", "BAL", 3.5, 43.5, 0.30, 0.1, 0.00, 179.0, 0.15),
        ("Alec Pierce", "IND", 2.9, 46.5, 0.30, 0.2, 0.00, 183.0, 0.22),
        ("Dontayvion Wicks", "GB", 3.3, 43.0, 0.28, 0.4, 0.00, 186.0, 0.24),
        ("Joshua Palmer", "BUF", 3.4, 43.5, 0.26, 0.3, 0.00, 188.0, 0.21),
        ("Adonai Mitchell", "IND", 3.1, 42.0, 0.26, 0.6, 0.00, 192.0, 0.26),
        ("Jalen Coker", "CAR", 3.4, 42.5, 0.25, 0.3, 0.00, 195.0, 0.24),
        ("Elic Ayomanor", "TEN", 3.3, 42.0, 0.26, 0.4, 0.00, 197.0, 0.26),
        ("Darius Slayton", "NYG", 3.1, 43.0, 0.24, 0.4, 0.00, 200.0, 0.17),
        ("Calvin Austin III", "PIT", 3.1, 41.0, 0.24, 1.8, 0.01, 203.0, 0.21),
        ("Roman Wilson", "PIT", 3.0, 39.5, 0.24, 0.8, 0.00, 207.0, 0.24),
        ("Andrei Iosivas", "CIN", 2.9, 38.5, 0.27, 0.3, 0.00, 210.0, 0.22),
        ("Jalen Nailor", "MIN", 2.8, 38.0, 0.25, 0.5, 0.00, 213.0, 0.20),
        ("Kayshon Boutte", "NE", 3.0, 39.0, 0.23, 0.4, 0.00, 217.0, 0.22),
        ("Malik Washington", "MIA", 3.2, 37.5, 0.21, 2.0, 0.01, 220.0, 0.22),
        ("Troy Franklin", "DEN", 2.9, 38.5, 0.24, 0.8, 0.00, 223.0, 0.24),
        ("Devaughn Vele", "DEN", 3.1, 37.5, 0.22, 0.2, 0.00, 227.0, 0.19),
        ("Amari Cooper", "LV", 3.2, 39.0, 0.24, 0.1, 0.00, 230.0, 0.15),
        ("Tyler Lockett", "TEN", 3.1, 36.5, 0.21, 0.2, 0.00, 233.0, 0.14),
        ("Brandin Cooks", "NO", 2.9, 36.0, 0.21, 0.5, 0.00, 236.0, 0.14),
        ("Noah Brown", "WAS", 2.8, 36.5, 0.21, 0.2, 0.00, 240.0, 0.16),
        ("Jalen Royals", "KC", 2.9, 37.0, 0.23, 0.8, 0.01, 243.0, 0.26),
        ("Pat Bryant", "DEN", 2.8, 36.0, 0.22, 0.3, 0.00, 246.0, 0.24),
        ("Isaac TeSlaa", "DET", 2.6, 35.0, 0.21, 0.4, 0.00, 250.0, 0.23),
        ("Tory Horton", "SEA", 2.7, 35.5, 0.21, 0.4, 0.00, 253.0, 0.24),
        ("sterling Shepard", "TB", 2.5, 31.0, 0.17, 0.3, 0.00, 258.0, 0.12),
    ]
    wrs = [
        ("Sterling Shepard", *rest) if name == "sterling Shepard" else (name, *rest)
        for name, *rest in wrs
    ]

    # TEs: (name, team, rec, rec_yds, rec_td, adp, breakout_prob)
    tes = [
        ("Brock Bowers", "LV", 6.3, 71.0, 0.46, 15.0, 0.26),
        ("Trey McBride", "ARI", 6.2, 68.0, 0.42, 19.5, 0.24),
        ("George Kittle", "SF", 4.9, 64.5, 0.48, 34.0, 0.20),
        ("Sam LaPorta", "DET", 4.9, 55.5, 0.44, 48.0, 0.23),
        ("T.J. Hockenson", "MIN", 5.1, 54.5, 0.38, 58.5, 0.21),
        ("Travis Kelce", "KC", 5.3, 53.0, 0.38, 60.0, 0.16),
        ("Jonnu Smith", "PIT", 4.6, 49.5, 0.36, 77.0, 0.20),
        ("Evan Engram", "DEN", 5.0, 48.5, 0.30, 81.0, 0.21),
        ("Mark Andrews", "BAL", 4.0, 47.5, 0.46, 85.5, 0.20),
        ("David Njoku", "CLE", 4.7, 48.0, 0.36, 89.0, 0.21),
        ("Tyler Warren", "IND", 4.5, 49.0, 0.35, 93.0, 0.30),
        ("Colston Loveland", "CHI", 4.2, 46.5, 0.33, 101.0, 0.30),
        ("Tucker Kraft", "GB", 3.9, 46.5, 0.36, 104.5, 0.25),
        ("Jake Ferguson", "DAL", 4.4, 44.5, 0.30, 111.0, 0.21),
        ("Dallas Goedert", "PHI", 4.1, 45.5, 0.28, 120.5, 0.19),
        ("Dalton Kincaid", "BUF", 4.3, 44.5, 0.28, 123.5, 0.25),
        ("Kyle Pitts", "ATL", 3.7, 44.0, 0.28, 130.0, 0.25),
        ("Isaiah Likely", "BAL", 3.4, 40.5, 0.32, 142.0, 0.28),
        ("Hunter Henry", "NE", 3.9, 41.0, 0.28, 149.0, 0.18),
        ("Zach Ertz", "WAS", 3.8, 37.5, 0.27, 159.0, 0.14),
        ("Pat Freiermuth", "PIT", 3.7, 37.5, 0.28, 162.0, 0.18),
        ("Cade Otton", "TB", 3.8, 38.0, 0.25, 170.5, 0.19),
        ("Mike Gesicki", "CIN", 3.5, 38.5, 0.25, 177.0, 0.19),
        ("Mason Taylor", "NYJ", 3.5, 37.0, 0.24, 184.0, 0.26),
        ("Brenton Strange", "JAX", 3.4, 36.5, 0.24, 191.0, 0.24),
        ("Chig Okonkwo", "TEN", 3.3, 36.0, 0.22, 196.0, 0.22),
        ("Juwan Johnson", "NO", 3.1, 34.5, 0.24, 202.0, 0.19),
        ("Ja'Tavion Sanders", "CAR", 3.2, 34.5, 0.22, 209.0, 0.24),
        ("Cole Kmet", "CHI", 3.0, 32.5, 0.22, 215.0, 0.17),
        ("Noah Gray", "KC", 2.8, 31.5, 0.23, 222.0, 0.21),
        ("Theo Johnson", "NYG", 3.0, 32.0, 0.21, 225.0, 0.23),
        ("Elijah Arroyo", "SEA", 2.9, 32.0, 0.22, 231.0, 0.25),
        ("Dalton Schultz", "HOU", 3.2, 32.5, 0.20, 235.0, 0.16),
        ("Harold Fannin Jr.", "CLE", 2.8, 31.0, 0.20, 242.0, 0.25),
        ("Terrance Ferguson", "LAR", 2.8, 30.5, 0.21, 247.0, 0.24),
        ("Tyler Higbee", "LAR", 2.7, 28.5, 0.19, 254.0, 0.14),
    ]

    # Kickers: (name, team, fg_0_39, fg_40_49, fg_50_plus, xp_made, adp)
    kickers = [
        ("Brandon Aubrey", "DAL", 0.92, 0.58, 0.42, 2.3, 134.0),
        ("Cameron Dicker", "LAC", 0.90, 0.55, 0.34, 2.4, 145.0),
        ("Jake Bates", "DET", 0.86, 0.50, 0.32, 3.1, 153.0),
        ("Chris Boswell", "PIT", 0.92, 0.56, 0.34, 2.1, 160.5),
        ("Ka'imi Fairbairn", "HOU", 0.88, 0.54, 0.36, 2.4, 167.5),
        ("Harrison Butker", "KC", 0.88, 0.52, 0.32, 2.7, 173.5),
        ("Chase McLaughlin", "TB", 0.86, 0.50, 0.32, 2.7, 180.0),
        ("Tyler Bass", "BUF", 0.82, 0.48, 0.28, 3.0, 186.5),
        ("Evan McPherson", "CIN", 0.82, 0.48, 0.30, 2.9, 193.0),
        ("Jake Elliott", "PHI", 0.82, 0.47, 0.27, 2.9, 199.0),
        ("Wil Lutz", "DEN", 0.84, 0.48, 0.26, 2.4, 205.0),
        ("Younghoe Koo", "ATL", 0.83, 0.48, 0.27, 2.4, 211.0),
        ("Jason Sanders", "MIA", 0.82, 0.47, 0.27, 2.4, 218.0),
        ("Will Reichard", "MIN", 0.82, 0.47, 0.27, 2.5, 224.5),
        ("Joshua Karty", "LAR", 0.81, 0.46, 0.25, 2.5, 237.0),
        ("Cairo Santos", "CHI", 0.82, 0.45, 0.22, 2.3, 245.0),
    ]

    # DSTs: (name, team, dst_base_ppg, adp)
    dsts = [
        ("Broncos D/ST", "DEN", 8.9, 136.5),
        ("Eagles D/ST", "PHI", 8.7, 144.5),
        ("Vikings D/ST", "MIN", 8.6, 151.5),
        ("Steelers D/ST", "PIT", 8.5, 158.5),
        ("Ravens D/ST", "BAL", 8.4, 164.5),
        ("Texans D/ST", "HOU", 8.3, 171.5),
        ("Bills D/ST", "BUF", 8.1, 178.5),
        ("Chiefs D/ST", "KC", 8.0, 184.5),
        ("Lions D/ST", "DET", 7.9, 190.5),
        ("Packers D/ST", "GB", 7.8, 196.5),
        ("Chargers D/ST", "LAC", 7.7, 201.5),
        ("49ers D/ST", "SF", 7.7, 208.0),
        ("Seahawks D/ST", "SEA", 7.5, 214.5),
        ("Jets D/ST", "NYJ", 7.4, 220.5),
        ("Buccaneers D/ST", "TB", 7.3, 232.5),
        ("Bears D/ST", "CHI", 7.2, 248.0),
    ]

    raw_records: list[dict[str, Any]] = []

    for name, team, py, ptd, pint, ry, rtd, adp in qbs:
        st = zero_stats()
        st.update({
            "pass_yds": py,
            "pass_td": ptd,
            "interceptions": pint,
            "rush_yds": ry,
            "rush_td": rtd,
            "fumbles_lost": 0.14,
            "two_pt_conv": 0.04,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 0,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.16),
            "starter_name": None,
            "injury_prob": 0.05,
            "breakout_prob": 0.22 if adp > 90 else 0.15,
            "consensus_adp": adp,
        })

    for name, team, ry, rtd, rec, recy, rectd, adp, inj in starter_rbs:
        st = zero_stats()
        st.update({
            "rush_yds": ry,
            "rush_td": rtd,
            "rec": rec,
            "rec_yds": recy,
            "rec_td": rectd,
            "fumbles_lost": 0.07,
            "two_pt_conv": 0.03,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 1,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.18),
            "starter_name": None,
            "injury_prob": inj,
            "breakout_prob": 0.20,
            "consensus_adp": adp,
        })

    for (
        name, team, starter_name, bry, brtd, brec, brecy,
        cry, crtd, crec, crecy, adp, bprob,
    ) in handcuff_rbs:
        st = zero_stats()
        st.update({
            "rush_yds": bry,
            "rush_td": brtd,
            "rec": brec,
            "rec_yds": brecy,
            "rec_td": round(brec * 0.045, 3),
            "fumbles_lost": 0.04,
            "two_pt_conv": 0.01,
        })
        cst = zero_stats()
        cst.update({
            "rush_yds": cry,
            "rush_td": crtd,
            "rec": crec,
            "rec_yds": crecy,
            "rec_td": round(crec * 0.055, 3),
            "fumbles_lost": 0.07,
            "two_pt_conv": 0.03,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 1,
            "raw_stats": round_stats(st),
            "contingent_stats": round_stats(cst),
            "ceiling_stats": scale_stats(cst, 1.06),
            "starter_name": starter_name,
            "injury_prob": 0.07,
            "breakout_prob": bprob,
            "consensus_adp": adp,
        })

    for name, team, rec, recy, rectd, ry, rtd, adp, bprob in wrs:
        st = zero_stats()
        st.update({
            "rush_yds": ry,
            "rush_td": rtd,
            "rec": rec,
            "rec_yds": recy,
            "rec_td": rectd,
            "fumbles_lost": 0.04,
            "two_pt_conv": 0.03,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 2,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.22 if adp > 75 else 1.15),
            "starter_name": None,
            "injury_prob": 0.065,
            "breakout_prob": bprob,
            "consensus_adp": adp,
        })

    for name, team, rec, recy, rectd, adp, bprob in tes:
        st = zero_stats()
        st.update({
            "rec": rec,
            "rec_yds": recy,
            "rec_td": rectd,
            "fumbles_lost": 0.03,
            "two_pt_conv": 0.02,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 3,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.22 if adp > 85 else 1.15),
            "starter_name": None,
            "injury_prob": 0.07,
            "breakout_prob": bprob,
            "consensus_adp": adp,
        })

    for name, team, fg39, fg49, fg50, xp, adp in kickers:
        st = zero_stats()
        st.update({
            "fg_0_39": fg39,
            "fg_40_49": fg49,
            "fg_50_plus": fg50,
            "xp_made": xp,
        })
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 4,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.10),
            "starter_name": None,
            "injury_prob": 0.02,
            "breakout_prob": 0.08,
            "consensus_adp": adp,
        })

    for name, team, dst_ppg, adp in dsts:
        st = zero_stats()
        st.update({"dst_base_ppg": dst_ppg})
        raw_records.append({
            "name": name,
            "team": team,
            "pos_id": 5,
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, 1.15),
            "starter_name": None,
            "injury_prob": 0.0,
            "breakout_prob": 0.12,
            "consensus_adp": adp,
        })

    # Sort deterministically by consensus_adp then name so IDs 0..N-1 align cleanly
    raw_records.sort(key=lambda r: (float(r["consensus_adp"]), str(r["name"])))

    name_to_id: dict[str, int] = {
        rec["name"]: idx for idx, rec in enumerate(raw_records)
    }

    players: list[dict[str, Any]] = []
    for idx, rec in enumerate(raw_records):
        starter_name = rec["starter_name"]
        starter_id = name_to_id[starter_name] if starter_name else -1
        team = rec["team"]
        bye_week = TEAM_BYE_MAP.get(team, 0)
        sleeper_id = f"slp_{1000 + idx}" if rec["pos_id"] != 5 else team
        espn_id = f"{3900000 + idx * 17}" if rec["pos_id"] != 5 else f"-160{idx % 32:02d}"

        players.append({
            "id": idx,
            "name": rec["name"],
            "team": team,
            "pos_id": rec["pos_id"],
            "bye_week": bye_week,
            "external_ids": {
                "sleeper_id": sleeper_id,
                "espn_id": espn_id,
            },
            "raw_stats": rec["raw_stats"],
            "contingent_stats": rec["contingent_stats"],
            "ceiling_stats": rec["ceiling_stats"],
            "starter_id": starter_id,
            "injury_prob": round(float(rec["injury_prob"]), 3),
            "breakout_prob": round(float(rec["breakout_prob"]), 3),
            "consensus_adp": round(float(rec["consensus_adp"]), 1),
        })

    return players


def build_catalog_payload(players: list[dict[str, Any]]) -> dict[str, Any]:
    assert len(players) >= 250, f"Expected >=250 players, got {len(players)}"
    assert len(players) <= 512, f"DraftMask supports <=512 players, got {len(players)}"
    return {
        "schema_version": 1,
        "season": 2026,
        "source": "draft-copilot-baseline-v1",
        "generated_at": "2026-08-15T00:00:00Z",
        "players": players,
    }


def normalize_fbg_name(name: str, pos_id: int) -> str:
    import unicodedata

    cleaned = unicodedata.normalize("NFKD", name.strip()).encode("ascii", "ignore").decode("ascii")
    if pos_id == 5:
        # Convert "Houston Texans" -> "Texans D/ST", "San Francisco 49ers" -> "49ers D/ST"
        short = cleaned.split()[-1]
        if not short.upper().endswith("D/ST"):
            return f"{short} D/ST"
        return cleaned
    aliases = {
        "Ken Walker III": "Kenneth Walker III",
        "Patrick Mahomes II": "Patrick Mahomes",
        "Michael Pittman Jr": "Michael Pittman Jr.",
        "Brian Robinson Jr": "Brian Robinson Jr.",
        "Tre' Harris": "Tre Harris",
        "KC Concepcion Jr.": "KC Concepcion",
        "LeQuint Allen Jr.": "LeQuint Allen",
        "Nicholas Singleton": "Nick Singleton",
        "Ted Hurst III": "Ted Hurst",
    }
    return aliases.get(cleaned, cleaned)


def ingest_fbg_csv(csv_path: Path, max_players: int = 440) -> list[dict[str, Any]]:
    """Ingest a Footballguys preseason raw-stat CSV or rankings CSV into raw weekly stat records."""
    import csv

    pos_map = {
        "QB": 0, "RB": 1, "WR": 2, "TE": 3,
        "PK": 4, "K": 4, "DEF": 5, "DST": 5, "D/ST": 5, "TD": 5,
    }
    raw_records: list[dict[str, Any]] = []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        for idx, row in enumerate(reader):
            pos_raw = (row.get("pos") or row.get("Pos") or "").strip().upper()
            pos_letters = "".join(ch for ch in pos_raw if ch.isalpha() or ch == "/")
            if pos_letters not in pos_map:
                continue
            pos_id = pos_map[pos_letters]
            raw_name = (
                row.get("name")
                or row.get("Player")
                or f"{row.get('first', '').strip()} {row.get('last', '').strip()}"
            ).strip()
            if not raw_name:
                continue
            name = normalize_fbg_name(raw_name, pos_id)
            raw_team = (row.get("team") or row.get("Team") or "FA").strip().upper()
            team_aliases = {"JAC": "JAX", "WSH": "WAS", "LA": "LAR"}
            team = team_aliases.get(raw_team, raw_team)

            # Empirical NFL positional baseline weekly missed-game rates
            base_inj = {0: 0.085, 1: 0.130, 2: 0.100, 3: 0.105, 4: 0.025, 5: 0.0}[pos_id]
            gp = max(float(row.get("GP") or row.get("Games") or row.get("games") or 16.0), 1.0)
            raw_inj = 1.0 - (gp / 17.0)
            if pos_id == 5:
                inj_prob = 0.0
            elif gp >= 13.0:
                # Blend FBG games-played projection with empirical positional prior
                inj_prob = min(max(0.5 * raw_inj + 0.5 * base_inj, 0.02), 0.30)
            else:
                inj_prob = min(max(raw_inj, base_inj), 0.30)

            # Conserve expected seasonal points for low-GP backups/part-timers (gp < 11.9)
            effective_gp = max(gp, 17.0 * (1.0 - inj_prob))

            bye_col = (row.get("Bye") or row.get("bye") or "").strip()
            if bye_col.isdigit() and int(bye_col) > 0:
                bye_week = int(bye_col)
            else:
                bye_week = next(
                    (w for w in range(5, 15) if str(row.get(str(w), "1")).strip() in ("0", "0.0", "")),
                    TEAM_BYE_MAP.get(team, 10),
                )
            if bye_week <= 0:
                bye_week = 10  # Never grant FA players a free 17th active week

            st = zero_stats()
            if "pyds" in row or "ryds" in row or "rec" in row:
                st.update({
                    "pass_yds": float(row.get("pyds") or 0.0) / effective_gp,
                    "pass_td": float(row.get("ptds") or 0.0) / effective_gp,
                    "interceptions": float(row.get("pint") or 0.0) / effective_gp,
                    "rush_yds": float(row.get("ryds") or 0.0) / effective_gp,
                    "rush_td": float(row.get("rtds") or 0.0) / effective_gp,
                    "rec": float(row.get("rec") or 0.0) / effective_gp,
                    "rec_yds": float(row.get("cyds") or 0.0) / effective_gp,
                    "rec_td": float(row.get("ctds") or 0.0) / effective_gp,
                    "fumbles_lost": float(row.get("fum") or 0.0) / effective_gp,
                    "fg_0_39": (float(row.get("FGM") or 0.0) * 0.52) / effective_gp,
                    "fg_40_49": (float(row.get("FGM") or 0.0) * 0.31) / effective_gp,
                    "fg_50_plus": (float(row.get("FGM") or 0.0) * 0.17) / effective_gp,
                    "xp_made": float(row.get("EPM") or 0.0) / effective_gp,
                    "dst_base_ppg": (
                        float(row.get("Points") or row.get("points") or 0.0) / effective_gp
                        if pos_id == 5
                        else 0.0
                    ),
                })
                ppr_ppg = max(float(row.get("Points") or row.get("points") or 0.0) / effective_gp, 0.0)
            else:
                # Decompose Footballguys PPR seasonal projection (Points / effective_gp) into realistic
                # active-game raw stat shares whose exact PPR weekly score matches the regressed target.
                ppr_ppg = max(float(row.get("Points") or row.get("points") or 0.0) / effective_gp, 0.0)
                # Regress preseason K and DST spreads toward streaming mean to reflect low preseason R^2
                if pos_id == 4:
                    ppr_ppg = 7.7 + 0.45 * (ppr_ppg - 7.7)
                elif pos_id == 5:
                    ppr_ppg = 7.4 + 0.50 * (ppr_ppg - 7.4)

                if pos_id == 0:
                    # 0.04*pass_yds + 4*pass_td - 2*int + 0.1*rush_yds + 6*rush_td == ppr_ppg
                    ints = 0.55 if ppr_ppg >= 12.0 else 0.35
                    gross = ppr_ppg + 2.0 * ints
                    st.update({
                        "pass_yds": (gross * 0.48) / 0.04,
                        "pass_td": (gross * 0.33) / 4.0,
                        "interceptions": ints,
                        "rush_yds": (gross * 0.11) / 0.10,
                        "rush_td": (gross * 0.08) / 6.0,
                    })
                elif pos_id == 1:
                    # 0.1*rush_yds + 6*rush_td + 1.0*rec + 0.1*rec_yds + 6*rec_td == ppr_ppg
                    st.update({
                        "rush_yds": (ppr_ppg * 0.40) / 0.10,
                        "rush_td": (ppr_ppg * 0.22) / 6.0,
                        "rec": ppr_ppg * 0.18,
                        "rec_yds": (ppr_ppg * 0.14) / 0.10,
                        "rec_td": (ppr_ppg * 0.06) / 6.0,
                    })
                elif pos_id == 2:
                    st.update({
                        "rec": ppr_ppg * 0.33,
                        "rec_yds": (ppr_ppg * 0.46) / 0.10,
                        "rec_td": (ppr_ppg * 0.21) / 6.0,
                    })
                elif pos_id == 3:
                    st.update({
                        "rec": ppr_ppg * 0.36,
                        "rec_yds": (ppr_ppg * 0.43) / 0.10,
                        "rec_td": (ppr_ppg * 0.21) / 6.0,
                    })
                elif pos_id == 4:
                    # 3*fg39 + 4*fg49 + 5*fg50 + 1*xp == ppr_ppg
                    st.update({
                        "fg_0_39": (ppr_ppg * 0.34) / 3.0,
                        "fg_40_49": (ppr_ppg * 0.25) / 4.0,
                        "fg_50_plus": (ppr_ppg * 0.15) / 5.0,
                        "xp_made": ppr_ppg * 0.26,
                    })
                else:
                    st.update({"dst_base_ppg": ppr_ppg})

            adp_raw = str(row.get("ADP") or row.get("adp") or "").strip()
            rank_raw = str(row.get("rank") or (idx + 1)).strip()
            fallback_adp = float(rank_raw) if rank_raw.replace(".", "", 1).isdigit() else float(idx + 1)
            adp = float(adp_raw) if adp_raw.replace(".", "", 1).isdigit() else fallback_adp

            upside_raw = str(row.get("Upside") or row.get("upside") or "").strip()
            upside_val = float(upside_raw) if upside_raw.replace(".", "", 1).isdigit() else 0.0
            if pos_id in (4, 5):
                upside_boost = 1.06
                breakout_prob = 0.05
            else:
                upside_boost = 1.08 + 0.05 * upside_val
                breakout_prob = min(0.10 + 0.055 * upside_val, 0.35)

            raw_records.append({
                "id": 0,
                "name": name,
                "team": team,
                "pos_id": pos_id,
                "bye_week": bye_week,
                "external_ids": {
                    "sleeper_id": row.get("id") or (team if pos_id == 5 else f"fbg_{idx + 1}"),
                    "espn_id": None,
                },
                "raw_stats": round_stats(st),
                "contingent_stats": None,
                "ceiling_stats": scale_stats(st, min(upside_boost, 1.32)),
                "starter_id": -1,
                "injury_prob": round(inj_prob, 3),
                "breakout_prob": round(breakout_prob, 3),
                "consensus_adp": round(max(adp, 1.0), 1),
                "_fbg_rank": fallback_adp,
                "_ppr_ppg": ppr_ppg,
            })

    # Keep top max_players + ALL 32 Kickers and ALL 32 DSTs (never drop NFL teams)
    raw_records.sort(key=lambda r: (r["_fbg_rank"], r["consensus_adp"]))
    selected = list(raw_records[:max_players])
    selected_names = {r["name"] for r in selected}
    for pos_extra in (4, 5):
        extras = [r for r in raw_records[max_players:] if r["pos_id"] == pos_extra and r["name"] not in selected_names]
        for r in extras:
            if len(selected) < 512:
                selected.append(r)
                selected_names.add(r["name"])

    # Assign contiguous IDs 0..N-1
    for idx, rec in enumerate(selected):
        rec["id"] = idx

    # Link coupled team RB handcuffs: pick each team's true RB1 by highest _ppr_ppg (>= 11.5),
    # link only real RB2 backups (base >= 2.5), cap contingent_ppg <= 0.90 * starter_ppg,
    # and NEVER overwrite ceiling_stats with contingent_stats (prevents double-counting).
    team_rbs: dict[str, list[dict[str, Any]]] = {}
    for rec in selected:
        if rec["pos_id"] == 1 and rec["team"] != "FA":
            team_rbs.setdefault(rec["team"], []).append(rec)

    for team_list in team_rbs.values():
        team_list.sort(key=lambda r: r["_ppr_ppg"], reverse=True)
        if len(team_list) < 2:
            continue
        starter = team_list[0]
        if starter["_ppr_ppg"] < 11.5:
            continue
        # Link only the single primary RB2 handcuff per team (never let 2 backups spike simultaneously)
        linked = 0
        for rec in team_list[1:]:
            if linked >= 1:
                break
            base_ppg = rec["_ppr_ppg"]
            if base_ppg < 2.5 or base_ppg >= starter["_ppr_ppg"]:
                continue
            target_cont = min(base_ppg + 0.50 * starter["_ppr_ppg"], starter["_ppr_ppg"] * 0.90)
            if target_cont >= base_ppg + 1.5:
                boost_factor = target_cont / base_ppg
                rec["starter_id"] = starter["id"]
                rec["contingent_stats"] = scale_stats(rec["raw_stats"], boost_factor)
                linked += 1

    for rec in selected:
        rec.pop("_fbg_rank", None)
        rec.pop("_ppr_ppg", None)

    return selected


def _link_single_team_handcuffs(players: list[dict[str, Any]], ppr_fn: Any) -> None:
    """Link strictly 1 primary RB2 handcuff per NFL team (capped <= 0.90x starter PPG)."""
    team_rbs: dict[str, list[tuple[dict[str, Any], float]]] = {}
    for rec in players:
        rec["starter_id"] = -1
        rec["contingent_stats"] = None
        if rec["pos_id"] == 1 and rec["team"] != "FA":
            team_rbs.setdefault(rec["team"], []).append((rec, ppr_fn(rec["raw_stats"])))

    for team_list in team_rbs.values():
        team_list.sort(key=lambda item: item[1], reverse=True)
        if len(team_list) < 2:
            continue
        starter, starter_ppg = team_list[0]
        if starter_ppg < 11.5:
            continue
        for rec, base_ppg in team_list[1:]:
            if base_ppg < 2.5 or base_ppg >= starter_ppg:
                continue
            target_cont = min(base_ppg + 0.50 * starter_ppg, starter_ppg * 0.90)
            if target_cont >= base_ppg + 1.5:
                rec["starter_id"] = starter["id"]
                rec["contingent_stats"] = scale_stats(rec["raw_stats"], target_cont / base_ppg)
                break


def _calc_ppr_ppg(st: dict[str, float]) -> float:
    return (
        st.get("pass_yds", 0.0) * 0.04
        + st.get("pass_td", 0.0) * 4.0
        - st.get("interceptions", 0.0) * 2.0
        + st.get("rush_yds", 0.0) * 0.1
        + st.get("rush_td", 0.0) * 6.0
        + st.get("rec", 0.0) * 1.0
        + st.get("rec_yds", 0.0) * 0.1
        + st.get("rec_td", 0.0) * 6.0
        - st.get("fumbles_lost", 0.0) * 2.0
        + st.get("two_pt_conv", 0.0) * 2.0
        + st.get("fg_0_39", 0.0) * 3.0
        + st.get("fg_40_49", 0.0) * 4.0
        + st.get("fg_50_plus", 0.0) * 5.0
        + st.get("xp_made", 0.0) * 1.0
        + st.get("dst_base_ppg", 0.0)
    )


def ingest_sleeper_json(json_path: Path, max_players: int = 440) -> list[dict[str, Any]]:
    """Ingest Sleeper full-season raw-stat projections JSON into normalized weekly catalog records."""
    pos_map = {"QB": 0, "RB": 1, "WR": 2, "TE": 3, "K": 4, "DEF": 5}
    base_inj = {0: 0.085, 1: 0.130, 2: 0.100, 3: 0.105, 4: 0.025, 5: 0.0}
    team_aliases = {"JAC": "JAX", "WSH": "WAS", "LA": "LAR"}

    rows = json.loads(json_path.read_text(encoding="utf-8"))
    raw_records: list[dict[str, Any]] = []
    seen_names: set[str] = set()

    for row in rows:
        pl = row.get("player") or {}
        pos_str = str(pl.get("position") or "").upper()
        if pos_str not in pos_map:
            continue
        pos_id = pos_map[pos_str]
        stats = row.get("stats") or {}
        pts_ppr = float(stats.get("pts_ppr") or stats.get("pts_std") or 0.0)
        if pts_ppr <= 0.0:
            continue

        first = str(pl.get("first_name") or "").strip()
        last = str(pl.get("last_name") or "").strip()
        raw_name = f"{first} {last}".strip()
        if not raw_name:
            continue
        name = normalize_fbg_name(raw_name, pos_id)
        if name.lower() in seen_names:
            continue
        seen_names.add(name.lower())

        raw_team = str(pl.get("team") or "FA").strip().upper()
        team = team_aliases.get(raw_team, raw_team)
        bye_week = TEAM_BYE_MAP.get(team, 10)
        if bye_week <= 0:
            bye_week = 10

        games_denom = 17.0
        st = zero_stats()
        if pos_id == 5:
            raw_dst_ppg = pts_ppr / games_denom
            reg_dst_ppg = 7.4 + 0.50 * (raw_dst_ppg - 7.4)
            st["dst_base_ppg"] = reg_dst_ppg
        elif pos_id == 4:
            raw_k_ppg = pts_ppr / games_denom
            reg_k_ppg = 7.7 + 0.45 * (raw_k_ppg - 7.7)
            fg39 = (
                float(stats.get("fgm_0_19") or 0.0)
                + float(stats.get("fgm_20_29") or 0.0)
                + float(stats.get("fgm_30_39") or 0.0)
            ) / games_denom
            fg49 = float(stats.get("fgm_40_49") or 0.0) / games_denom
            fg50 = float(stats.get("fgm_50p") or 0.0) / games_denom
            xpm = float(stats.get("xpm") or 0.0) / games_denom
            raw_sum = fg39 * 3.0 + fg49 * 4.0 + fg50 * 5.0 + xpm
            if raw_sum > 0.5:
                ratio = reg_k_ppg / raw_sum
                st["fg_0_39"] = fg39 * ratio
                st["fg_40_49"] = fg49 * ratio
                st["fg_50_plus"] = fg50 * ratio
                st["xp_made"] = xpm * ratio
            else:
                st["fg_0_39"] = (reg_k_ppg * 0.34) / 3.0
                st["fg_40_49"] = (reg_k_ppg * 0.25) / 4.0
                st["fg_50_plus"] = (reg_k_ppg * 0.15) / 5.0
                st["xp_made"] = reg_k_ppg * 0.26
        else:
            st.update({
                "pass_yds": float(stats.get("pass_yd") or 0.0) / games_denom,
                "pass_td": float(stats.get("pass_td") or 0.0) / games_denom,
                "interceptions": float(stats.get("pass_int") or 0.0) / games_denom,
                "rush_yds": float(stats.get("rush_yd") or 0.0) / games_denom,
                "rush_td": float(stats.get("rush_td") or 0.0) / games_denom,
                "rec": float(stats.get("rec") or 0.0) / games_denom,
                "rec_yds": float(stats.get("rec_yd") or 0.0) / games_denom,
                "rec_td": float(stats.get("rec_td") or 0.0) / games_denom,
                "fumbles_lost": float(stats.get("fum_lost") or 0.0) / games_denom,
                "two_pt_conv": (
                    float(stats.get("pass_2pt") or 0.0)
                    + float(stats.get("rush_2pt") or 0.0)
                    + float(stats.get("rec_2pt") or 0.0)
                ) / games_denom,
            })

        adp = float(stats.get("adp_ppr") or 999.0)
        if adp >= 900.0 or adp <= 0.0:
            adp = 400.0 - min(pts_ppr, 350.0)

        ppr_ppg = _calc_ppr_ppg(st)
        if pos_id in (4, 5):
            upside_boost = 1.06
            breakout_prob = 0.05
        else:
            upside_boost = 1.18 if adp > 75.0 else 1.12
            breakout_prob = 0.20 if adp > 75.0 else 0.12

        raw_records.append({
            "id": 0,
            "name": name,
            "team": team,
            "pos_id": pos_id,
            "bye_week": bye_week,
            "external_ids": {
                "sleeper_id": str(row.get("player_id") or team),
                "espn_id": None,
            },
            "raw_stats": round_stats(st),
            "contingent_stats": None,
            "ceiling_stats": scale_stats(st, upside_boost),
            "starter_id": -1,
            "injury_prob": round(base_inj[pos_id], 3),
            "breakout_prob": round(breakout_prob, 3),
            "consensus_adp": round(max(adp, 1.0), 1),
            "_sort_key": (adp if adp < 350.0 else 500.0 - ppr_ppg, -ppr_ppg),
        })

    raw_records.sort(key=lambda r: r["_sort_key"])
    selected = list(raw_records[:max_players])
    selected_names = {r["name"] for r in selected}
    for pos_extra in (4, 5):
        extras = [r for r in raw_records[max_players:] if r["pos_id"] == pos_extra and r["name"] not in selected_names]
        for r in extras:
            if len(selected) < 512:
                selected.append(r)
                selected_names.add(r["name"])

    for idx, rec in enumerate(selected):
        rec["id"] = idx
        rec.pop("_sort_key", None)

    _link_single_team_handcuffs(selected, _calc_ppr_ppg)
    return selected


def blend_consensus_catalog(
    fbg_players: list[dict[str, Any]],
    sleeper_players: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Blend Footballguys 2026 + Sleeper 2026 into an aggregated consensus catalog.

    Preserves Sleeper's true per-player raw stat ratios (rushing vs. receiving vs. passing)
    while averaging weekly PPR totals and ADP 50/50 on matched players so single-site outliers
    are smoothed out cleanly.
    """
    sleeper_by_name = {p["name"].lower(): p for p in sleeper_players}
    blended: list[dict[str, Any]] = []

    for fbg in fbg_players:
        slp = sleeper_by_name.get(fbg["name"].lower())
        if slp and slp["pos_id"] == fbg["pos_id"]:
            fbg_ppg = _calc_ppr_ppg(fbg["raw_stats"])
            slp_ppg = _calc_ppr_ppg(slp["raw_stats"])
            target_ppg = 0.5 * fbg_ppg + 0.5 * slp_ppg
            if slp_ppg > 0.25:
                st = scale_stats(slp["raw_stats"], target_ppg / slp_ppg)
            else:
                st = dict(fbg["raw_stats"])

            # Average ADP when Sleeper has a real draft ADP (< 300)
            slp_adp = float(slp["consensus_adp"])
            fbg_adp = float(fbg["consensus_adp"])
            adp = 0.5 * fbg_adp + 0.5 * slp_adp if slp_adp < 300.0 else fbg_adp

            # Scale ceiling proportionally to blended raw_stats
            fbg_ceil_ratio = (
                _calc_ppr_ppg(fbg["ceiling_stats"]) / max(fbg_ppg, 0.5)
                if fbg.get("ceiling_stats")
                else 1.12
            )
            ceil_ratio = min(max(fbg_ceil_ratio, 1.06), 1.32)

            blended.append({
                "id": 0,
                "name": fbg["name"],
                "team": fbg["team"] if fbg["team"] != "FA" else slp["team"],
                "pos_id": fbg["pos_id"],
                "bye_week": fbg["bye_week"] or slp["bye_week"] or 10,
                "external_ids": {
                    "sleeper_id": slp["external_ids"].get("sleeper_id") or fbg["external_ids"].get("sleeper_id"),
                    "espn_id": fbg["external_ids"].get("espn_id"),
                },
                "raw_stats": round_stats(st),
                "contingent_stats": None,
                "ceiling_stats": scale_stats(st, ceil_ratio),
                "starter_id": -1,
                "injury_prob": round(0.5 * fbg["injury_prob"] + 0.5 * slp["injury_prob"], 3),
                "breakout_prob": round(0.5 * fbg["breakout_prob"] + 0.5 * slp["breakout_prob"], 3),
                "consensus_adp": round(max(adp, 1.0), 1),
            })
        else:
            blended.append(json.loads(json.dumps(fbg)))

    blended.sort(key=lambda r: (r["consensus_adp"], -_calc_ppr_ppg(r["raw_stats"]), r["name"]))
    for idx, rec in enumerate(blended):
        rec["id"] = idx
    _link_single_team_handcuffs(blended, _calc_ppr_ppg)
    return blended


def sync_league_keeper_ids(players: list[dict[str, Any]], league_path: Path) -> None:
    if not league_path.exists():
        return
    league = json.loads(league_path.read_text(encoding="utf-8"))
    name_to_id = {p["name"]: p["id"] for p in players}
    changed = False
    for keeper in league.get("keepers", []):
        resolved = name_to_id.get(keeper["player_name"])
        if resolved is not None and keeper.get("player_id") != resolved:
            keeper["player_id"] = resolved
            changed = True
    if changed:
        league_path.write_text(json.dumps(league, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Build Draft Copilot raw stat catalog JSON.")
    parser.add_argument(
        "--fbg-csv",
        type=Path,
        default=Path("data/fbg-2026-preseason.csv"),
        help="Footballguys preseason raw-stat or rankings CSV file to ingest.",
    )
    parser.add_argument(
        "--sleeper-json",
        type=Path,
        default=Path("data/sleeper-2026-projections.json"),
        help="Sleeper 2026 preseason raw-stat projections JSON path.",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("data/sample-catalog.json"),
        help="Primary output catalog JSON path.",
    )
    parser.add_argument(
        "--mirror",
        type=Path,
        default=Path("extension/public/data/default-catalog.json"),
        help="Optional mirror output path for extension bundled catalog.",
    )
    parser.add_argument(
        "--sync-league",
        type=Path,
        default=Path("data/leagues/espn-12tm-ppr-1k.json"),
        help="Optional league fixture path to sync keeper player_ids against catalog.",
    )
    args = parser.parse_args()

    fbg_players: list[dict[str, Any]] | None = None
    sleeper_players: list[dict[str, Any]] | None = None

    if args.fbg_csv and args.fbg_csv.exists():
        fbg_players = ingest_fbg_csv(args.fbg_csv)
    if args.sleeper_json and args.sleeper_json.exists():
        sleeper_players = ingest_sleeper_json(args.sleeper_json)

    # Enrich Footballguys 2026 with Sleeper's true per-player rushing/receiving/passing stat ratios
    # while keeping Footballguys's superior PPG totals (r=0.828) and ADP 100% intact.
    if fbg_players is not None and sleeper_players is not None:
        sleeper_by_name = {p["name"].lower(): p for p in sleeper_players}
        for fbg in fbg_players:
            if fbg["pos_id"] > 3:
                continue
            slp = sleeper_by_name.get(fbg["name"].lower())
            if not slp or slp["pos_id"] != fbg["pos_id"]:
                continue
            fbg_ppg = _calc_ppr_ppg(fbg["raw_stats"])
            slp_ppg = _calc_ppr_ppg(slp["raw_stats"])
            if fbg_ppg > 0.5 and slp_ppg > 1.0:
                new_raw = scale_stats(slp["raw_stats"], fbg_ppg / slp_ppg)
                ceil_ratio = (
                    _calc_ppr_ppg(fbg["ceiling_stats"]) / fbg_ppg
                    if fbg.get("ceiling_stats")
                    else 1.12
                )
                fbg["raw_stats"] = round_stats(new_raw)
                fbg["ceiling_stats"] = scale_stats(new_raw, min(max(ceil_ratio, 1.06), 1.32))
            if slp["external_ids"].get("sleeper_id"):
                fbg["external_ids"]["sleeper_id"] = slp["external_ids"]["sleeper_id"]
        _link_single_team_handcuffs(fbg_players, _calc_ppr_ppg)

    # Emit standalone secondary presets for the extension dropdown
    if sleeper_players is not None:
        slp_payload = build_catalog_payload(sleeper_players)
        slp_payload["source"] = "sleeper-2026-preseason-raw"
        slp_out = Path("extension/public/data/sleeper-2026-catalog.json")
        slp_out.parent.mkdir(parents=True, exist_ok=True)
        slp_out.write_text(json.dumps(slp_payload, indent=2) + "\n", encoding="utf-8")

    if fbg_players is not None and sleeper_players is not None:
        cons_players = blend_consensus_catalog(fbg_players, sleeper_players)
        cons_payload = build_catalog_payload(cons_players)
        cons_payload["source"] = "consensus-2026-fbg-sleeper"
        cons_out = Path("extension/public/data/consensus-2026-catalog.json")
        cons_out.parent.mkdir(parents=True, exist_ok=True)
        cons_out.write_text(json.dumps(cons_payload, indent=2) + "\n", encoding="utf-8")

    # Default catalog: Footballguys 2026 (highest verified 2026 accuracy r=0.828)
    if fbg_players is not None:
        players = fbg_players
        source_tag = "footballguys-2026-preseason"
    elif sleeper_players is not None:
        players = sleeper_players
        source_tag = "sleeper-2026-preseason-raw"
    else:
        players = build_baseline_players()
        source_tag = "draft-copilot-baseline-v1"
    payload = build_catalog_payload(players)
    payload["source"] = source_tag
    encoded = json.dumps(payload, indent=2) + "\n"

    for target in (args.out, args.mirror):
        if target:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(encoded, encoding="utf-8")

    if args.sync_league:
        sync_league_keeper_ids(players, args.sync_league)

    handcuff_count = sum(1 for p in players if p["starter_id"] >= 0)
    print(
        f"Built catalog with {len(players)} players "
        f"({handcuff_count} coupled handcuffs) -> {args.out} & {args.mirror}"
    )


if __name__ == "__main__":
    main()
