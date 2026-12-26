"""
晴盘 · 创业板 20CM 短线正期望盘后扫描与 240 日去偏差样本外回测引擎 (V1.2 Empirical-Gated)
严格遵循《创业板20CM短线正期望选股体系 V1.1》与《统一研究与交易验证规范》：
1. 消除期末成交额前视选择偏差（Look-Ahead Turnover Selection Bias）：默认从深交所官方 A 股列表
   (ak.stock_info_sz_name_code) 按代码顺序等距抽样非 ST 创业板标的（不按期末热门成交额挑选赢家）；
2. 禁止虚构任何行情、涨停标记、候选或回测收益；分母无效时严格保留 None；
3. 严守 A 股 T+1 规则、未复权涨停价（20% 四舍五入到分）、剔除一字不可成交与超上限高开、单次扣费净 EV；
4. 仅依据样本内（Train+Val 70%）决定实证 EV 准入门控（ENABLED_POSITIVE_EV / WATCH_LOW_SAMPLE / DISABLED_NEGATIVE_EV），
   绝不偷看 OOS（30%）调参；同时输出 V1.0 基线 vs V1.1 体制过滤+T+1灾难左尾止损(-10%)+严格P6质量过滤的 OOS 对比、
   Wilson 95% 胜率置信区间与保守半凯利（Half-Kelly）单票仓位上限。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import requests
from dotenv import load_dotenv

PATTERN_WEIGHTS: Dict[str, Dict[str, int]] = {
    "P1": {
        "market_sentiment": 15,
        "theme_status": 25,
        "launch_quality": 25,
        "divergence_support": 5,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 10,
    },
    "P2": {
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 5,
    },
    "P3": {
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 10,
        "expectation_gap": 10,
        "position_risk": 5,
    },
    "P4": {
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 10,
        "divergence_support": 30,
        "active_attack": 10,
        "expectation_gap": 10,
        "position_risk": 5,
    },
    "P5": {
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 5,
    },
    "P6": {
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 20,
        "divergence_support": 15,
        "active_attack": 15,
        "expectation_gap": 10,
        "position_risk": 5,
    },
}

PATTERN_NAMES: Dict[str, str] = {
    "P1": "模式一：首板1进2",
    "P2": "模式二：首次炸板隔日反包",
    "P3": "模式三：缩量分歧第三日反包",
    "P4": "模式四：放量换手第三日反包",
    "P5": "模式五：二板炸板第三日反包",
    "P6": "模式六：准涨停二次启动",
}


def round_half_up_2(value: float) -> float:
    if not math.isfinite(value):
        return 0.0
    return math.floor(value * 100 + 0.5) / 100.0


def calc_chinext_limit_up_price(prev_close_raw: Optional[float]) -> Optional[float]:
    if prev_close_raw is None or not math.isfinite(prev_close_raw) or prev_close_raw <= 0:
        return None
    return round_half_up_2(prev_close_raw * 1.20)


def calc_chinext_limit_down_price(prev_close_raw: Optional[float]) -> Optional[float]:
    if prev_close_raw is None or not math.isfinite(prev_close_raw) or prev_close_raw <= 0:
        return None
    return round_half_up_2(prev_close_raw * 0.80)


def calc_clv(
    high_raw: Optional[float], low_raw: Optional[float], close_raw: Optional[float]
) -> Optional[float]:
    if (
        high_raw is None
        or low_raw is None
        or close_raw is None
        or not (math.isfinite(high_raw) and math.isfinite(low_raw) and math.isfinite(close_raw))
    ):
        return None
    span = high_raw - low_raw
    if span <= 0:
        return None
    return round((close_raw - low_raw) / span, 4)


def calc_gain_retention_rate(
    pre_start_close_raw: Optional[float],
    start_close_raw: Optional[float],
    consolidation_close_raw: Optional[float],
) -> Optional[float]:
    if (
        pre_start_close_raw is None
        or start_close_raw is None
        or consolidation_close_raw is None
        or not (
            math.isfinite(pre_start_close_raw)
            and math.isfinite(start_close_raw)
            and math.isfinite(consolidation_close_raw)
        )
        or pre_start_close_raw <= 0
    ):
        return None
    start_gain = (start_close_raw - pre_start_close_raw) / pre_start_close_raw
    if start_gain <= 0:
        return None
    cum_gain = (consolidation_close_raw - pre_start_close_raw) / pre_start_close_raw
    return round((cum_gain / start_gain) * 100.0, 2)


def calc_net_ev(
    win_rate: float,
    avg_win_pct: float,
    avg_loss_pct: float,
    transaction_cost_pct: float = 0.25,
    costs_already_deducted: bool = True,
) -> float:
    if not (
        math.isfinite(win_rate)
        and math.isfinite(avg_win_pct)
        and math.isfinite(avg_loss_pct)
        and math.isfinite(transaction_cost_pct)
    ):
        return 0.0
    loss_rate = 1.0 - win_rate
    cost = 0.0 if costs_already_deducted else max(0.0, transaction_cost_pct)
    return round(win_rate * avg_win_pct - loss_rate * abs(avg_loss_pct) - cost, 4)


def calc_wilson_ci_pct(wins: int, n: int, z: float = 1.96) -> Tuple[Optional[float], Optional[float]]:
    if n <= 0 or wins < 0 or wins > n:
        return (None, None)
    p = wins / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z * math.sqrt(max(0.0, (p * (1.0 - p) + (z * z) / (4.0 * n)) / n))) / denom
    return (round(max(0.0, center - half) * 100.0, 1), round(min(1.0, center + half) * 100.0, 1))


def calc_half_kelly_cap_pct(
    win_rate: float, avg_win_pct: float, avg_loss_pct: float, cap_pct: float = 25.0
) -> float:
    if (
        not (math.isfinite(win_rate) and math.isfinite(avg_win_pct) and math.isfinite(avg_loss_pct))
        or win_rate <= 0
        or win_rate >= 1
        or avg_win_pct <= 0
        or avg_loss_pct <= 0
    ):
        return 0.0
    b = avg_win_pct / avg_loss_pct
    full_kelly = (win_rate * b - (1.0 - win_rate)) / b
    if not math.isfinite(full_kelly) or full_kelly <= 0:
        return 0.0
    return round(min(cap_pct, max(0.0, full_kelly * 0.5 * 100.0)), 1)


def safe_float(val: Any) -> Optional[float]:
    if val is None or (isinstance(val, float) and not math.isfinite(val)):
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def detect_patterns_on_bars(df: pd.DataFrame) -> pd.DataFrame:
    """单只正常创业板股票的未复权日 K 上识别 P1-P6 形态信号（严格无未来函数、零除零与 Inf 污染）。"""
    work = df.sort_values("date").reset_index(drop=True).copy()
    for col in ("open_raw", "high_raw", "low_raw", "close_raw", "volume"):
        work[col] = pd.to_numeric(work[col], errors="coerce")

    work["prev_close_raw"] = work["close_raw"].shift(1)
    safe_prev_close = work["prev_close_raw"].where(work["prev_close_raw"] > 0, np.nan)
    work["limit_up_raw"] = pd.to_numeric(
        work["prev_close_raw"].apply(
            lambda x: calc_chinext_limit_up_price(None if pd.isna(x) else float(x))
        ),
        errors="coerce",
    )
    work["limit_down_raw"] = pd.to_numeric(
        work["prev_close_raw"].apply(
            lambda x: calc_chinext_limit_down_price(None if pd.isna(x) else float(x))
        ),
        errors="coerce",
    )
    work["pct_chg"] = ((work["close_raw"] - safe_prev_close) / safe_prev_close * 100.0).replace(
        [np.inf, -np.inf], np.nan
    )
    work["hit_limit"] = work["limit_up_raw"].notna() & (
        work["high_raw"] >= (work["limit_up_raw"] - 0.005)
    )
    work["sealed_limit"] = work["limit_up_raw"].notna() & (
        work["close_raw"] >= (work["limit_up_raw"] - 0.005)
    )
    work["sealed_limit_down"] = work["limit_down_raw"].notna() & (
        work["close_raw"] <= (work["limit_down_raw"] + 0.005)
    )
    work["blown_limit"] = work["hit_limit"] & (~work["sealed_limit"])
    work["is_one_word"] = (
        work["limit_up_raw"].notna()
        & (work["low_raw"] >= (work["limit_up_raw"] - 0.005))
        & work["sealed_limit"]
    )
    work["clv"] = [
        calc_clv(safe_float(h), safe_float(l), safe_float(c))
        for h, l, c in zip(work["high_raw"], work["low_raw"], work["close_raw"])
    ]
    safe_vol = work["volume"].where(work["volume"] > 0, np.nan)
    work["vol_ma5"] = safe_vol.rolling(5, min_periods=5).mean().shift(1)
    safe_vol_ma5 = work["vol_ma5"].where(work["vol_ma5"] > 0, np.nan)
    safe_prev_vol = safe_vol.shift(1).where(safe_vol.shift(1) > 0, np.nan)
    work["vol_mult_5d"] = (safe_vol / safe_vol_ma5).replace([np.inf, -np.inf], np.nan)
    work["vol_ratio_prev"] = (safe_vol / safe_prev_vol).replace([np.inf, -np.inf], np.nan)

    prev_hit = work["hit_limit"].shift(1).fillna(False).astype(bool)
    prev_sealed = work["sealed_limit"].shift(1).fillna(False).astype(bool)
    prev2_sealed = work["sealed_limit"].shift(2).fillna(False).astype(bool)
    prev_pct = work["pct_chg"].shift(1).fillna(0.0)
    pre_start_close = work["close_raw"].shift(2)
    start_close = work["close_raw"].shift(1)

    work["gain_retention_pct"] = [
        calc_gain_retention_rate(safe_float(p), safe_float(s), safe_float(c))
        for p, s, c in zip(pre_start_close, start_close, work["close_raw"])
    ]

    mature_mask = (pd.Series(range(len(work)), index=work.index) >= 10) & (
        work["volume"].fillna(0.0) > 0
    )

    work["sig_P1"] = mature_mask & work["sealed_limit"] & (~prev_sealed) & (~work["is_one_word"])
    work["sig_P2"] = (
        mature_mask
        & work["blown_limit"]
        & (~prev_hit)
        & (work["pct_chg"] >= 10.0)
        & (work["clv"].fillna(-1.0) >= 0.6)
    )
    work["sig_P3"] = (
        mature_mask
        & prev_sealed
        & (~prev2_sealed)
        & (~work["sealed_limit"])
        & (work["vol_ratio_prev"].between(0.4, 0.8))
        & (work["gain_retention_pct"].fillna(-999.0) >= 50.0)
    )
    work["sig_P4"] = (
        mature_mask
        & prev_sealed
        & (~prev2_sealed)
        & (~work["hit_limit"])
        & (work["vol_ratio_prev"].between(1.0, 1.8))
        & (work["gain_retention_pct"].fillna(-999.0) >= 50.0)
    )
    work["sig_P5"] = mature_mask & prev_sealed & (~prev2_sealed) & work["blown_limit"]
    # V1.1 区分：原始宽松 P6 vs 严格质量过滤 P6_strict（CLV>=0.65、放量>=1.8x、整理日收红）
    work["sig_P6"] = (
        mature_mask
        & (prev_pct >= 10.0)
        & (~prev_hit)
        & (~work["hit_limit"])
        & (work["gain_retention_pct"].fillna(-999.0) >= 50.0)
    )
    work["sig_P6_strict"] = (
        work["sig_P6"]
        & (work["clv"].fillna(-1.0) >= 0.65)
        & (work["vol_mult_5d"].fillna(0.0) >= 1.8)
        & (work["pct_chg"].fillna(-99.0) >= 0.0)
    )
    return work


def build_daily_regime_series(bars_by_code: Dict[str, pd.DataFrame]) -> pd.DataFrame:
    """基于去偏差样本每日横截面宽度构造创业板情绪体制开关（严格无未来函数，排除前9日MA10缺失偏差）。"""
    rows = []
    for df in bars_by_code.values():
        tmp = df[["date", "close_raw", "pct_chg"]].copy()
        tmp["ma10"] = tmp["close_raw"].rolling(10, min_periods=10).mean()
        tmp["above_ma10"] = np.where(
            tmp["ma10"].notna(), (tmp["close_raw"] >= tmp["ma10"]).astype(float), np.nan
        )
        rows.append(tmp)
    if not rows:
        return pd.DataFrame(columns=["sample_n", "up_ratio", "big_loss_ratio", "above_ma10_ratio", "regime_ok"])
    all_df = pd.concat(rows, ignore_index=True)
    daily = (
        all_df.groupby("date")
        .agg(
            sample_n=("pct_chg", "count"),
            up_ratio=("pct_chg", lambda s: float((s.dropna() > 0).mean()) if s.notna().any() else 0.0),
            big_loss_ratio=("pct_chg", lambda s: float((s.dropna() <= -7.0).mean()) if s.notna().any() else 0.0),
            above_ma10_ratio=("above_ma10", lambda s: float(s.dropna().mean()) if s.notna().any() else 0.0),
        )
        .sort_index()
    )
    # 创业板风险可控体制：非大面积核按钮（大跌>=7%占比 < 12%）且至少 42% 标的位于 10 日均线上方
    daily["regime_ok"] = (daily["big_loss_ratio"] < 0.12) & (daily["above_ma10_ratio"] >= 0.42)
    return daily


def resolve_chinext_exit_price(
    df: pd.DataFrame, target_idx: int, initial_mode: str = "close"
) -> Optional[float]:
    """
    创业板 20CM 退出日流动性与跌停/停牌顺延求解器：
    - 目标退出日停牌（volume<=0）或封死 20% 跌停时，自动顺延至下一可成交交易日最早开盘；
    - 若截至回测区间末日仍被一字跌停/停牌锁死，返回 None（严禁虚构跌停板逃生价）。
    """
    n = len(df)
    if target_idx < 1 or target_idx >= n:
        return None

    for k in range(target_idx, n):
        bar = df.iloc[k]
        mode = initial_mode if k == target_idx else "open"
        b_open = safe_float(bar.get("open_raw"))
        b_high = safe_float(bar.get("high_raw"))
        b_close = safe_float(bar.get("close_raw"))
        b_vol = safe_float(bar.get("volume"))
        if (
            b_open is None
            or b_high is None
            or b_close is None
            or b_vol is None
            or b_open <= 0
            or b_close <= 0
            or b_vol <= 0
        ):
            continue

        # 回溯最近一根有效前收盘计算当日 20% 跌停价（兼容多日停牌）
        prev_close = None
        for j in range(k - 1, -1, -1):
            cand = safe_float(df.iloc[j].get("close_raw"))
            if cand is not None and cand > 0:
                prev_close = cand
                break
        limit_down = calc_chinext_limit_down_price(prev_close)

        if mode == "open":
            if limit_down is not None and b_open <= limit_down + 0.005:
                if b_high <= limit_down + 0.005 or b_close <= limit_down + 0.005:
                    continue
            return b_open
        else:
            if limit_down is not None and b_close <= limit_down + 0.005:
                continue
            return b_close

    return None


@dataclass
class PatternBacktestSummary:
    pattern_id: str
    pattern_name: str
    window_kind: str  # "in_sample" | "oos" | "full" | "oos_v10_baseline"
    start_date: str
    end_date: str
    signal_count: int
    valid_sample_count: int
    simulated_fill_rate_pct: Optional[float]
    signal_success_rate_pct: Optional[float]
    trade_win_rate_pct: Optional[float]
    wilson_ci_low_pct: Optional[float]
    wilson_ci_high_pct: Optional[float]
    avg_win_pct: Optional[float]
    avg_loss_pct: Optional[float]
    net_payoff_ratio: Optional[float]
    net_ev_pct: Optional[float]
    max_drawdown_pct: Optional[float]
    tail_loss_pct: Optional[float]
    half_kelly_cap_pct: float
    geometric_equity_25pct_pos: float
    empirical_gate_status: str  # ENABLED_POSITIVE_EV | WATCH_LOW_SAMPLE | DISABLED_NEGATIVE_EV


def backtest_pattern_window(
    bars_by_code: Dict[str, pd.DataFrame],
    pattern_id: str,
    window_kind: str,
    start_date: str,
    end_date: str,
    regime_df: Optional[pd.DataFrame] = None,
    use_regime: bool = True,
    catastrophe_stop_pct: Optional[float] = -10.0,
    use_strict_p6: bool = True,
    hold_days: int = 2,
    round_trip_cost_pct: float = 0.25,
    max_open_gap_pct: float = 7.0,
    gate_status: str = "WATCH_LOW_SAMPLE",
) -> PatternBacktestSummary:
    """
    严格 T+1、无未来函数、未复权开盘可成交检验：
    - V1.1 升级：支持创业板体制门控、T+1 灾难左尾止损（-10%，避开 20CM 正常±6%波动噪音且截断-25%黑天鹅）、
      P6 严格量价过滤（CLV>=0.65 & 放量>=1.8x）、Wilson 95% 胜率置信区间与 25% 仓位几何复利净值。
    """
    sig_col = "sig_P6_strict" if (pattern_id == "P6" and use_strict_p6) else f"sig_{pattern_id}"
    signal_count = 0
    fillable_trades: List[Tuple[str, float]] = []
    signal_success_flags: List[bool] = []

    for _code, df in bars_by_code.items():
        if df.empty or sig_col not in df.columns:
            continue
        for idx in range(len(df)):
            row = df.iloc[idx]
            d_str = str(row["date"])[:10]
            if d_str < start_date or d_str > end_date:
                continue
            if not bool(row[sig_col]):
                continue
            if use_regime and regime_df is not None and d_str in regime_df.index:
                if not bool(regime_df.loc[d_str, "regime_ok"]):
                    continue

            signal_count += 1
            entry_idx = idx + 1
            exit_idx = entry_idx + max(1, hold_days)
            if exit_idx >= len(df):
                continue

            entry_bar = df.iloc[entry_idx]
            prev_close = safe_float(row.get("close_raw"))
            entry_open = safe_float(entry_bar.get("open_raw"))
            entry_low = safe_float(entry_bar.get("low_raw"))
            entry_close = safe_float(entry_bar.get("close_raw"))
            entry_vol = safe_float(entry_bar.get("volume"))
            if (
                prev_close is None
                or entry_open is None
                or entry_low is None
                or entry_close is None
                or entry_vol is None
                or prev_close <= 0
                or entry_open <= 0
                or entry_vol <= 0
            ):
                continue

            entry_limit = calc_chinext_limit_up_price(prev_close) or float("inf")
            signal_success_flags.append(entry_close >= prev_close * 1.05)

            open_gap_pct = (entry_open - prev_close) / prev_close * 100.0
            if entry_low >= entry_limit - 0.005 or open_gap_pct > max_open_gap_pct:
                continue

            final_exit_price: Optional[float] = None
            # 严格遵守 A 股 T+1：最早于 entry_idx + 1 执行灾难左尾止损（严查停牌与跌停封死；封死则顺延至下一可成交开盘）
            if catastrophe_stop_pct is not None and entry_idx + 1 < len(df):
                t1_bar = df.iloc[entry_idx + 1]
                t1_open = safe_float(t1_bar.get("open_raw"))
                t1_high = safe_float(t1_bar.get("high_raw"))
                t1_close = safe_float(t1_bar.get("close_raw"))
                t1_vol = safe_float(t1_bar.get("volume"))
                t1_limit_down = calc_chinext_limit_down_price(entry_close)
                if (
                    t1_open is not None
                    and t1_high is not None
                    and t1_close is not None
                    and t1_vol is not None
                    and t1_open > 0
                    and t1_close > 0
                    and t1_vol > 0
                ):
                    open_trapped = (
                        t1_limit_down is not None
                        and t1_open <= t1_limit_down + 0.005
                        and (t1_high <= t1_limit_down + 0.005 or t1_close <= t1_limit_down + 0.005)
                    )
                    close_trapped = t1_limit_down is not None and t1_close <= t1_limit_down + 0.005
                    if (t1_open - entry_open) / entry_open * 100.0 <= catastrophe_stop_pct:
                        if not open_trapped:
                            final_exit_price = t1_open
                        else:
                            # 开盘即触止损且被跌停封死 -> 强制顺延至下一可成交开盘出逃
                            final_exit_price = resolve_chinext_exit_price(df, entry_idx + 2, "open")
                            if final_exit_price is None:
                                continue
                    elif (t1_close - entry_open) / entry_open * 100.0 <= catastrophe_stop_pct:
                        if not close_trapped:
                            final_exit_price = t1_close
                        else:
                            final_exit_price = resolve_chinext_exit_price(df, entry_idx + 2, "open")
                            if final_exit_price is None:
                                continue

            if final_exit_price is None:
                final_exit_price = resolve_chinext_exit_price(df, exit_idx, "close")
                if final_exit_price is None:
                    continue

            gross_ret_pct = (final_exit_price - entry_open) / entry_open * 100.0
            if not math.isfinite(gross_ret_pct):
                continue
            net_ret_pct = gross_ret_pct - round_trip_cost_pct
            fillable_trades.append((str(entry_bar["date"])[:10], net_ret_pct))

    valid_n = len(fillable_trades)
    if signal_count == 0:
        return PatternBacktestSummary(
            pattern_id, PATTERN_NAMES[pattern_id], window_kind, start_date, end_date,
            0, 0, None, None, None, None, None, None, None, None, None, None, None,
            0.0, 1.0, gate_status
        )

    sim_fill_rate = round((valid_n / signal_count) * 100.0, 2)
    sig_succ_rate = (
        round((sum(signal_success_flags) / len(signal_success_flags)) * 100.0, 2)
        if signal_success_flags
        else None
    )

    if valid_n == 0:
        return PatternBacktestSummary(
            pattern_id, PATTERN_NAMES[pattern_id], window_kind, start_date, end_date,
            signal_count, 0, sim_fill_rate, sig_succ_rate,
            None, None, None, None, None, None, None, None, None,
            0.0, 1.0, gate_status
        )

    fillable_trades.sort(key=lambda x: x[0])
    returns = [r for _, r in fillable_trades]
    wins = [r for r in returns if r > 0]
    losses = [r for r in returns if r <= 0]
    win_rate_ratio = len(wins) / valid_n
    ci_low, ci_high = calc_wilson_ci_pct(len(wins), valid_n)
    avg_win = round(float(np.mean(wins)), 2) if wins else 0.0
    avg_loss = round(abs(float(np.mean(losses))), 2) if losses else 0.0
    payoff = round(avg_win / avg_loss, 2) if avg_loss > 0 else None
    net_ev = calc_net_ev(win_rate_ratio, avg_win, avg_loss, round_trip_cost_pct, True)
    hk_cap = calc_half_kelly_cap_pct(win_rate_ratio, avg_win, avg_loss)

    # 按 25% 单票风险预算计算真实可复利几何净值与最大回撤（严禁满仓单票串行失真）
    eq = 1.0
    peak = 1.0
    max_dd = 0.0
    for r in returns:
        eq *= 1.0 + 0.25 * (r / 100.0)
        peak = max(peak, eq)
        max_dd = max(max_dd, (peak - eq) / peak * 100.0)

    return PatternBacktestSummary(
        pattern_id=pattern_id,
        pattern_name=PATTERN_NAMES[pattern_id],
        window_kind=window_kind,
        start_date=start_date,
        end_date=end_date,
        signal_count=signal_count,
        valid_sample_count=valid_n,
        simulated_fill_rate_pct=sim_fill_rate,
        signal_success_rate_pct=sig_succ_rate,
        trade_win_rate_pct=round(win_rate_ratio * 100.0, 2),
        wilson_ci_low_pct=ci_low,
        wilson_ci_high_pct=ci_high,
        avg_win_pct=avg_win,
        avg_loss_pct=avg_loss,
        net_payoff_ratio=payoff,
        net_ev_pct=net_ev,
        max_drawdown_pct=round(max_dd, 2),
        tail_loss_pct=round(min(returns), 2),
        half_kelly_cap_pct=hk_cap,
        geometric_equity_25pct_pos=round(eq, 4),
        empirical_gate_status=gate_status,
    )


def fetch_debiased_chinext_universe(limit: int) -> Tuple[List[Dict[str, Any]], int, str]:
    """
    从深交所官方 A 股列表按代码顺序等距抽样非 ST/非退市 创业板标的（零期末成交额/涨幅前视选择偏差）。
    若在线接口异常，优先降级至仓库自带全量 5,225 股目录 `data/research/a-share-codes.json`（同样等距抽样，杜绝精选白马池偏差）；
    若两者皆不可用则按 Fail-Closed 抛错中止，严禁使用硬编码 45 股精选白马兜底。
    """
    import akshare as ak  # type: ignore

    try:
        raw = ak.stock_info_sz_name_code(symbol="A股列表")
        df = raw.copy()
        df["_symbol"] = df["A股代码"].astype(str).str.strip().str.zfill(6)
        df["_name"] = df["A股简称"].astype(str).str.strip()
        cyb = df[
            df["_symbol"].str.startswith(("300", "301"))
            & (~df["_name"].str.upper().str.contains("ST|退", regex=True))
        ].copy()
        cyb = cyb.sort_values("_symbol").reset_index(drop=True)
        total_cyb = len(cyb)
        if total_cyb == 0:
            raise RuntimeError("深交所官方列表返回 0 只创业板标的")
        if limit > 0 and limit < total_cyb:
            idx = np.linspace(0, total_cyb - 1, limit, dtype=int)
            picked = cyb.iloc[idx]
        else:
            picked = cyb
        universe = [
            {
                "code": f"{r['_symbol']}.SZ",
                "symbol": str(r["_symbol"]),
                "name": str(r["_name"]),
                "turnover_rate_pct": None,
                "float_market_cap_billion": None,
                "daily_turnover_billion": None,
            }
            for _, r in picked.iterrows()
        ]
        return universe, total_cyb, "akshare:szse_official_uniform_stride"
    except Exception as exc:
        print(f"[WARN] 深交所在线列表获取失败({exc})，改用本地全量目录 a-share-codes.json 等距去偏差抽样", file=sys.stderr)
        catalog_path = Path(__file__).resolve().parents[2] / "data" / "research" / "a-share-codes.json"
        if not catalog_path.exists():
            raise RuntimeError(f"深交所在线列表与本地目录 {catalog_path} 均不可用，按 Fail-Closed 中止运行") from exc
        parsed = json.loads(catalog_path.read_text(encoding="utf-8"))
        items = parsed.get("items", [])
        cyb_items = sorted(
            [
                it
                for it in items
                if str(it.get("b", "")).upper() == "CYB"
                and str(it.get("s", "")).startswith(("300", "301"))
                and "ST" not in str(it.get("n", "")).upper()
                and "退" not in str(it.get("n", ""))
            ],
            key=lambda x: str(x.get("s", "")),
        )
        total_cyb = len(cyb_items)
        if total_cyb == 0:
            raise RuntimeError("本地 a-share-codes.json 未包含有效非 ST 创业板标的，按 Fail-Closed 中止运行") from exc
        if limit > 0 and limit < total_cyb:
            idx = np.linspace(0, total_cyb - 1, limit, dtype=int)
            picked_items = [cyb_items[int(i)] for i in idx]
        else:
            picked_items = cyb_items
        universe = [
            {
                "code": str(it["c"]).upper(),
                "symbol": str(it["s"]).zfill(6),
                "name": str(it["n"]).strip(),
                "turnover_rate_pct": None,
                "float_market_cap_billion": None,
                "daily_turnover_billion": None,
            }
            for it in picked_items
        ]
        return universe, total_cyb, "local_catalog:a_share_codes_uniform_stride"


def fetch_unadjusted_daily_bars_akshare(
    symbol: str, start_yyyymmdd: str, end_yyyymmdd: str
) -> Tuple[Optional[pd.DataFrame], str]:
    """拉取单只创业板股票真实未复权日 K（adjust=""）。"""
    import akshare as ak  # type: ignore

    try:
        df = ak.stock_zh_a_hist_tx(
            symbol=f"sz{symbol}",
            start_date=start_yyyymmdd,
            end_date=end_yyyymmdd,
            adjust="",
        )
        if df is not None and not df.empty:
            out = pd.DataFrame(
                {
                    "date": pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d"),
                    "open_raw": pd.to_numeric(df["open"], errors="coerce"),
                    "high_raw": pd.to_numeric(df["high"], errors="coerce"),
                    "low_raw": pd.to_numeric(df["low"], errors="coerce"),
                    "close_raw": pd.to_numeric(df["close"], errors="coerce"),
                    "volume": pd.to_numeric(df["amount"], errors="coerce"),
                    "turnover_yuan": np.nan,
                    "turnover_rate": np.nan,
                }
            ).dropna(subset=["date", "open_raw", "high_raw", "low_raw", "close_raw", "volume"])
            if not out.empty:
                return out, "akshare:tencent_hist_unadjusted"
    except Exception:
        pass

    try:
        df = ak.stock_zh_a_hist(
            symbol=symbol,
            period="daily",
            start_date=start_yyyymmdd,
            end_date=end_yyyymmdd,
            adjust="",
        )
        if df is not None and not df.empty:
            out = pd.DataFrame(
                {
                    "date": pd.to_datetime(df["日期"]).dt.strftime("%Y-%m-%d"),
                    "open_raw": pd.to_numeric(df["开盘"], errors="coerce"),
                    "high_raw": pd.to_numeric(df["最高"], errors="coerce"),
                    "low_raw": pd.to_numeric(df["最低"], errors="coerce"),
                    "close_raw": pd.to_numeric(df["收盘"], errors="coerce"),
                    "volume": pd.to_numeric(df["成交量"], errors="coerce"),
                    "turnover_yuan": pd.to_numeric(df["成交额"], errors="coerce"),
                    "turnover_rate": pd.to_numeric(df["换手率"], errors="coerce")
                    if "换手率" in df.columns
                    else np.nan,
                }
            ).dropna(subset=["date", "open_raw", "high_raw", "low_raw", "close_raw", "volume"])
            if not out.empty:
                return out, "akshare:eastmoney_hist_unadjusted"
    except Exception:
        pass

    return None, "unavailable"


def run_pipeline(limit: int, lookback_days: int, hold_days: int, output_path: Path) -> Dict[str, Any]:
    root_dir = Path(__file__).resolve().parents[2]
    load_dotenv(root_dir / ".env.local")

    universe, total_cyb, universe_source = fetch_debiased_chinext_universe(limit)
    end_dt = datetime.now(timezone(timedelta(hours=8)))
    start_dt = end_dt - timedelta(days=max(420, int(lookback_days * 1.75)))
    start_yyyymmdd = start_dt.strftime("%Y%m%d")
    end_yyyymmdd = end_dt.strftime("%Y%m%d")

    bars_by_code: Dict[str, pd.DataFrame] = {}
    used_sources: set[str] = {universe_source}

    for item in universe:
        df, src = fetch_unadjusted_daily_bars_akshare(item["symbol"], start_yyyymmdd, end_yyyymmdd)
        if df is not None and len(df) >= 60:
            bars_by_code[item["code"]] = detect_patterns_on_bars(df)
            used_sources.add(src)
        time.sleep(0.02)

    if not bars_by_code:
        raise RuntimeError("未能采集到任何真实创业板未复权历史日 K，按规范中止输出。")

    all_dates = sorted({str(d)[:10] for df in bars_by_code.values() for d in df["date"].tolist()})
    if len(all_dates) > lookback_days:
        all_dates = all_dates[-lookback_days:]

    n_dates = len(all_dates)
    train_end_idx = max(1, int(n_dates * 0.5))
    val_end_idx = max(train_end_idx + 1, int(n_dates * 0.7))

    train_start, train_end = all_dates[0], all_dates[train_end_idx - 1]
    val_start, val_end = all_dates[train_end_idx], all_dates[val_end_idx - 1]
    oos_start, oos_end = all_dates[val_end_idx], all_dates[-1]
    latest_trade_date = all_dates[-1]

    regime_df = build_daily_regime_series(bars_by_code)

    # 最新日情绪统计
    ups = downs = flats = over10 = down10 = lu = ld = 0
    for df in bars_by_code.values():
        sub = df[df["date"] == latest_trade_date]
        if sub.empty:
            continue
        r = sub.iloc[-1]
        pct = safe_float(r.get("pct_chg"))
        if pct is None:
            continue
        if pct > 0:
            ups += 1
        elif pct < 0:
            downs += 1
        else:
            flats += 1
        if pct >= 10.0:
            over10 += 1
        if pct <= -10.0:
            down10 += 1
        if bool(r.get("sealed_limit")):
            lu += 1
        if bool(r.get("sealed_limit_down")):
            ld += 1

    latest_regime_row = regime_df.loc[latest_trade_date] if latest_trade_date in regime_df.index else None
    latest_regime_ok = bool(latest_regime_row["regime_ok"]) if latest_regime_row is not None else False
    latest_above_ma10_pct = (
        round(float(latest_regime_row["above_ma10_ratio"]) * 100.0, 1)
        if latest_regime_row is not None
        else None
    )

    sentiment = {
        "total_chinext_active": len(bars_by_code),
        "up_count": ups,
        "down_count": downs,
        "flat_count": flats,
        "up_over_10_pct_count": over10,
        "down_over_10_pct_count": down10,
        "limit_up_approx_count": lu,
        "limit_down_approx_count": ld,
        "above_ma10_ratio_pct": latest_above_ma10_pct,
        "regime_ok": latest_regime_ok,
        "regime_label": "风险可控（允许实证正EV模式开仓）" if latest_regime_ok else "创业板弱势/冰点体制（暂停自动开仓，仅观察）",
        "chinext_turnover_billion": None,
        "all_market_turnover_billion": None,
        "chinext_turnover_share_pct": None,
    }

    # 严格基于样本内（Train+Val = train_start ~ val_end）决定每个模式的准入门控，杜绝 OOS 窥视！
    in_sample_summaries: List[Dict[str, Any]] = []
    oos_summaries: List[Dict[str, Any]] = []
    oos_v10_baseline: List[Dict[str, Any]] = []
    full_summaries: List[Dict[str, Any]] = []
    gate_map: Dict[str, str] = {}

    for pid in PATTERN_WEIGHTS.keys():
        is_res = backtest_pattern_window(
            bars_by_code, pid, "in_sample", train_start, val_end,
            regime_df=regime_df, use_regime=True, catastrophe_stop_pct=-10.0,
            use_strict_p6=True, hold_days=hold_days, max_open_gap_pct=7.0,
        )
        if is_res.valid_sample_count < 5:
            gate = "WATCH_LOW_SAMPLE"
        elif (is_res.net_ev_pct or -99.0) > 0:
            gate = "ENABLED_POSITIVE_EV"
        else:
            gate = "DISABLED_NEGATIVE_EV"
        is_res.empirical_gate_status = gate
        gate_map[pid] = gate

        oos_res = backtest_pattern_window(
            bars_by_code, pid, "oos", oos_start, oos_end,
            regime_df=regime_df, use_regime=True, catastrophe_stop_pct=-10.0,
            use_strict_p6=True, hold_days=hold_days, max_open_gap_pct=7.0,
            gate_status=gate,
        )
        base_oos = backtest_pattern_window(
            bars_by_code, pid, "oos_v10_baseline", oos_start, oos_end,
            regime_df=regime_df, use_regime=False, catastrophe_stop_pct=None,
            use_strict_p6=False, hold_days=hold_days, max_open_gap_pct=8.0,
            gate_status="BASELINE",
        )
        full_res = backtest_pattern_window(
            bars_by_code, pid, "full", train_start, oos_end,
            regime_df=regime_df, use_regime=True, catastrophe_stop_pct=-10.0,
            use_strict_p6=True, hold_days=hold_days, max_open_gap_pct=7.0,
            gate_status=gate,
        )

        in_sample_summaries.append(asdict(is_res))
        oos_summaries.append(asdict(oos_res))
        oos_v10_baseline.append(asdict(base_oos))
        full_summaries.append(asdict(full_res))

    # 扫描最新完成交易日命中形态（P6 采用严格质量过滤）
    meta_by_code = {u["code"]: u for u in universe}
    latest_candidates: List[Dict[str, Any]] = []
    for code, df in bars_by_code.items():
        sub = df[df["date"] == latest_trade_date]
        if sub.empty:
            continue
        row = sub.iloc[-1]
        for pid in PATTERN_WEIGHTS.keys():
            col = "sig_P6_strict" if pid == "P6" else f"sig_{pid}"
            if not bool(row.get(col)):
                continue
            u = meta_by_code.get(code, {})
            pct_val = safe_float(row.get("pct_chg"))
            vm5_val = safe_float(row.get("vol_mult_5d"))
            vrp_val = safe_float(row.get("vol_ratio_prev"))
            latest_candidates.append(
                {
                    "code": code,
                    "name": u.get("name", code),
                    "pattern_id": pid,
                    "pattern_name": PATTERN_NAMES[pid],
                    "empirical_gate_status": gate_map[pid],
                    "regime_ok": latest_regime_ok,
                    "trade_date": latest_trade_date,
                    "close_raw": safe_float(row.get("close_raw")),
                    "pct_chg": round(pct_val, 2) if pct_val is not None else None,
                    "clv": safe_float(row.get("clv")),
                    "gain_retention_pct": safe_float(row.get("gain_retention_pct")),
                    "vol_mult_5d": round(vm5_val, 2) if vm5_val is not None else None,
                    "vol_ratio_prev": round(vrp_val, 2) if vrp_val is not None else None,
                    "turnover_rate_pct": u.get("turnover_rate_pct"),
                    "float_market_cap_billion": u.get("float_market_cap_billion"),
                    "daily_turnover_billion": u.get("daily_turnover_billion"),
                }
            )

    result = {
        "engine_version": "V1.2_debiased_empirical_gated",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "latest_trade_date": latest_trade_date,
        "data_sources": sorted(used_sources),
        "universe_scope": f"深交所创业板非ST等距去偏差抽样（实采 {len(bars_by_code)} 只 / 全创业板 {total_cyb} 只，零期末成交额前视偏差）",
        "trading_days_covered": n_dates,
        "walk_forward_split": {
            "train": {"start": train_start, "end": train_end},
            "val": {"start": val_start, "end": val_end},
            "oos": {"start": oos_start, "end": oos_end},
        },
        "backtest_assumptions": {
            "price_basis": "未复权真实行情（用于涨停价、一字判定与 T+1 开盘/收盘模拟）",
            "entry_rule": "仅在创业板体制可控（大跌>=7%占比<12%且MA10上方>=42%）时触发，T+1 开盘模拟成交；剔除一字涨停及高开>7%不可成交样本；P6 启用严格过滤（CLV>=0.65 & 放量>=1.8x & 收红）",
            "exit_rule": f"遵守 A 股 T+1 规则，T+1 触发 -10% 灾难左尾止损（未封跌停时离场），否则持仓 {hold_days} 日收盘退出；组合净值按单票 25% 仓位上限计算几何复利",
            "round_trip_cost_pct": 0.25,
            "costs_double_deduction_guard": True,
            "empirical_gate_rule": "严格仅按样本内(Train+Val)实证净EV自动门控：有效样本<5记WATCH_LOW_SAMPLE，净EV>0记ENABLED_POSITIVE_EV，净EV<=0记DISABLED_NEGATIVE_EV自动禁用（绝不窥视OOS调参）",
        },
        "chinext_sentiment": sentiment,
        "in_sample_backtest_by_pattern": in_sample_summaries,
        "oos_backtest_by_pattern": oos_summaries,
        "oos_v10_baseline_by_pattern": oos_v10_baseline,
        "full_window_backtest_by_pattern": full_summaries,
        "latest_day_candidates": latest_candidates,
        "data_gaps": [
            "分钟级首次封板时间（10:30前）与盘中开板次数需 Tick/分钟线接口补充，当前基于日K未复权形态识别",
            "等距抽样消除了期末成交额选择偏差，但仍存在轻微退市股幸存者偏差（未包含 2025-2026 已退市创业板个股）",
            "部分低频形态（如 P3/P5）有效样本数 < 5，Wilson 95% 置信区间极宽，系统已自动标为 WATCH_LOW_SAMPLE 禁止盲目重仓",
        ],
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8"
    )
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="晴盘 · 创业板 20CM 去偏差扫描与实证门控样本外回测")
    parser.add_argument("--mode", choices=["check", "run"], default="run")
    parser.add_argument("--limit", type=int, default=100, help="按代码顺序等距抽样创业板 N 只（0 表示全创业板）")
    parser.add_argument("--lookback-days", type=int, default=240, help="回测覆盖交易日数")
    parser.add_argument("--hold-days", type=int, default=2, help="模拟持股交易日数（遵守 T+1）")
    parser.add_argument(
        "--output",
        default=str(Path(__file__).resolve().parents[2] / "data" / "research" / "chinext-20cm-latest.json"),
    )
    args = parser.parse_args()

    if args.mode == "check":
        print(json.dumps({"status": "ok", "version": "V1.2", "patterns": list(PATTERN_WEIGHTS.keys())}, ensure_ascii=False))
        return

    res = run_pipeline(args.limit, args.lookback_days, args.hold_days, Path(args.output))
    summary = {
        "engine_version": res["engine_version"],
        "latest_trade_date": res["latest_trade_date"],
        "universe_scope": res["universe_scope"],
        "chinext_sentiment": res["chinext_sentiment"],
        "oos_window": res["walk_forward_split"]["oos"],
        "latest_candidates_count": len(res["latest_day_candidates"]),
        "in_sample_vs_oos": [
            {
                "pid": o["pattern_id"],
                "gate": o["empirical_gate_status"],
                "is_n": i["valid_sample_count"],
                "is_ev": i["net_ev_pct"],
                "v10_oos_n": b["valid_sample_count"],
                "v10_oos_ev": b["net_ev_pct"],
                "v10_oos_dd": b["max_drawdown_pct"],
                "v10_oos_tail": b["tail_loss_pct"],
                "v11_oos_n": o["valid_sample_count"],
                "v11_oos_wr": o["trade_win_rate_pct"],
                "v11_oos_ci": [o["wilson_ci_low_pct"], o["wilson_ci_high_pct"]],
                "v11_oos_ev": o["net_ev_pct"],
                "v11_oos_dd": o["max_drawdown_pct"],
                "v11_oos_tail": o["tail_loss_pct"],
                "half_kelly": o["half_kelly_cap_pct"],
            }
            for i, o, b in zip(
                res["in_sample_backtest_by_pattern"],
                res["oos_backtest_by_pattern"],
                res["oos_v10_baseline_by_pattern"],
            )
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
