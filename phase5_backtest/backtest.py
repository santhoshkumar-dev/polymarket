"""
Phase 5 — Backtesting Engine
============================
Reads the labeled `windows` collection (Phase 4 output) and tests whether
microstructure signals actually predicted the outcome, and whether they would
have beaten Polymarket's implied probability.

This is the moment of truth for the project's hypothesis. It is deliberately
read-only and rule-based (no ML yet — that's Phase 6); the point here is to see
if any raw signal carries edge before we throw models at it.

Run:
    pip install -r requirements.txt
    python backtest.py

Honest about sample size: with few labeled windows the numbers are noise. The
report prints N everywhere and refuses to declare an "edge" below MIN_SAMPLES.
"""

import os
import sys
from datetime import datetime, timezone

import numpy as np
import pandas as pd
from pymongo import MongoClient

MONGO_URL = os.environ.get("MONGO_URL", "mongodb://127.0.0.1:27017")
MONGO_DB = os.environ.get("MONGO_DB", "polymarket")

# Below this many trainable windows, treat all results as not yet meaningful.
MIN_SAMPLES = 200
# Polymarket effective fee/vig assumption for ROI net of costs.
VIG = 0.05


# --------------------------------------------------------------------------
# Data loading
# --------------------------------------------------------------------------
def load_windows() -> pd.DataFrame:
    client = MongoClient(MONGO_URL, serverSelectionTimeoutMS=5000)
    col = client[MONGO_DB]["windows"]
    # Trainable = labeled, verified against Polymarket, and not a dead-zone coin-flip.
    cur = col.find({"trainable": True})
    rows = list(cur)
    client.close()
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows)
    # Guarantee expected columns exist even if older docs predate a field.
    for c in ["yes_price_at_open", "no_price_at_open", "cvd", "macd_3_15",
              "bid_imbalance", "regime", "label"]:
        if c not in df.columns:
            df[c] = np.nan
    df["dt"] = pd.to_datetime(df["window_start_ms"], unit="ms", utc=True)
    return df.sort_values("window_start_ms").reset_index(drop=True)


# --------------------------------------------------------------------------
# Signals: each maps a row -> "UP" | "DOWN" | None (abstain)
# --------------------------------------------------------------------------
def s_cvd(r):
    if r.get("cvd") is None:
        return None
    return "UP" if r["cvd"] > 0 else "DOWN"


def s_macd(r):
    v = r.get("macd_3_15")
    if v is None:
        return None
    return "UP" if v > 0 else "DOWN"


def s_book(r):
    v = r.get("bid_imbalance")
    if v is None:
        return None
    if v > 0.6:
        return "UP"
    if v < 0.4:
        return "DOWN"
    return None


def s_combo(r):
    """The Moon-Dev-style confluence: order flow + momentum + book agree."""
    cvd, macd, imb = r.get("cvd"), r.get("macd_3_15"), r.get("bid_imbalance")
    if None in (cvd, macd, imb):
        return None
    if cvd > 0 and macd > 0 and imb > 0.6:
        return "UP"
    if cvd < 0 and macd < 0 and imb < 0.4:
        return "DOWN"
    return None


SIGNALS = {
    "cvd_sign": s_cvd,
    "macd_sign": s_macd,
    "book_imbalance": s_book,
    "combo_confluence": s_combo,
}


# --------------------------------------------------------------------------
# Evaluation
# --------------------------------------------------------------------------
def realized_edge(row, side):
    """Edge vs market for betting `side` at the price-at-open. None if no price."""
    yes = row.get("yes_price_at_open")
    if pd.isna(yes):
        return None
    yes = float(yes)
    if side == "UP":      # buy YES at `yes`, win (1) if label==1
        return (1.0 if row["label"] == 1 else 0.0) - yes
    else:                 # buy NO at (1-yes), win if label==0
        return (1.0 if row["label"] == 0 else 0.0) - (1.0 - yes)


def evaluate(df, signal_fn):
    preds, correct, edges = 0, 0, []
    for _, r in df.iterrows():
        side = signal_fn(r)
        if side is None:
            continue
        preds += 1
        actual = "UP" if r["label"] == 1 else "DOWN"
        if side == actual:
            correct += 1
        e = realized_edge(r, side)
        if e is not None:
            edges.append(e)
    n = len(df)
    return {
        "fired": preds,
        "coverage": preds / n if n else 0.0,
        "accuracy": correct / preds if preds else None,
        "edge_n": len(edges),
        "mean_edge": float(np.mean(edges)) if edges else None,
        "roi_net": (float(np.mean(edges)) - VIG) if edges else None,
    }


def market_baseline(df):
    """How good is the crowd? Brier score of yes_price_at_open vs outcome."""
    have = df[df["yes_price_at_open"].notna()].copy()
    if have.empty:
        return None
    p = have["yes_price_at_open"].astype(float).values
    y = have["label"].values
    brier = float(np.mean((p - y) ** 2))
    follow_acc = float(np.mean((p > 0.5).astype(int) == y))
    return {"n": len(have), "brier": brier, "follow_market_acc": follow_acc}


def pct(x):
    return "  n/a" if x is None else f"{x*100:5.1f}%"


def signed(x, mult=100):
    return "    n/a" if x is None else f"{x*mult:+6.2f}"


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------
def main():
    df = load_windows()
    print("=" * 60)
    print("PHASE 5 - BACKTEST")
    print("=" * 60)

    if df.empty:
        print("No trainable windows yet. Let the stack run to accumulate data,")
        print("then re-run. (Need labeled, verified, non-dead-zone windows.)")
        return

    n = len(df)
    span = f"{df['dt'].min():%Y-%m-%d %H:%M} -> {df['dt'].max():%Y-%m-%d %H:%M} UTC"
    up_rate = df["label"].mean()
    print(f"Trainable windows : {n}")
    print(f"Time span         : {span}")
    print(f"Class balance     : UP={up_rate*100:.1f}%  DOWN={(1-up_rate)*100:.1f}%")
    by_regime = df["regime"].value_counts().to_dict()
    print(f"By regime         : {by_regime}")
    with_price = int(df['yes_price_at_open'].notna().sum())
    print(f"With price-at-open: {with_price}/{n} (needed for edge metrics)")

    if n < MIN_SAMPLES:
        print(f"\n[!] Only {n} windows (< {MIN_SAMPLES}). Numbers below are NOT")
        print("    statistically meaningful - shown to validate the pipeline only.")

    mb = market_baseline(df)
    if mb:
        print(f"\nMarket baseline   : Brier={mb['brier']:.4f}  "
              f"follow-market acc={mb['follow_market_acc']*100:.1f}%  (n={mb['n']})")
    print(f"Majority-class acc: {max(up_rate, 1-up_rate)*100:.1f}%")

    print("\n" + "-" * 60)
    print(f"{'signal':<18}{'fired':>7}{'cover':>8}{'acc':>8}{'edge%':>8}{'ROInet%':>9}")
    print("-" * 60)
    for name, fn in SIGNALS.items():
        m = evaluate(df, fn)
        print(f"{name:<18}{m['fired']:>7}{pct(m['coverage']):>8}{pct(m['accuracy']):>8}"
              f"{signed(m['mean_edge']):>8}{signed(m['roi_net']):>9}")
    print("-" * 60)

    # Per-regime accuracy for the confluence signal (where edge is expected).
    print("\ncombo_confluence by regime:")
    for reg in ["trend", "range", "volatile"]:
        sub = df[df["regime"] == reg]
        if sub.empty:
            continue
        m = evaluate(sub, s_combo)
        print(f"  {reg:<10} n={len(sub):<4} fired={m['fired']:<4} acc={pct(m['accuracy'])}")

    print("\n" + "=" * 60)
    if n < MIN_SAMPLES:
        print("VERDICT: insufficient data - pipeline works, edge undetermined.")
    else:
        print("VERDICT: see edge% / ROInet% above. Positive ROInet across enough")
        print("trades in a regime = candidate edge worth modeling in Phase 6.")
    print("=" * 60)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"backtest failed: {e}", file=sys.stderr)
        sys.exit(1)
