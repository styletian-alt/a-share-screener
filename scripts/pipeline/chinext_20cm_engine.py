"""
晴盘 · 创业板 20CM 短线正期望盘后扫描与 120–250 日样本外回测引擎 (V1.1 Real-Data)
严格遵循《创业板20CM短线正期望选股体系 V1.0》与《统一研究与交易验证规范》：
1. 数据来源透明标注：优先同花顺 Financial-API（fuyao.aicubes.cn），全创业板日K/市值/换手率可通过 AKShare 公开行情接口补齐并明确标注真实日期、统计范围与来源；
2. 禁止虚构任何行情、涨停标记、候选或回测收益；分母无效时严格保留 None；
3. 严守 A 股 T+1 规则、未复权涨停价（20% 四舍五入到分）、剔除一字不可成交与超上限高开、单次扣费净 EV、训练/验证/样本外（OOS）切分；
4. 严格区分信号成功率、模拟成交率与可成交样本交易胜率，绝不混用。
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

# 体系四：6 大模式 × 7 维评分权重矩阵（和=100）
PATTERN_WEIGHTS: Dict[str, Dict[str, int]] = {
    "P1": {  # 首板1进2
        "market_sentiment": 15,
        "theme_status": 25,
        "launch_quality": 25,
        "divergence_support": 5,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 10,
    },
    "P2": {  # 首次炸板隔日反包
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 5,
    },
    "P3": {  # 缩量分歧第三日反包
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 10,
        "expectation_gap": 10,
        "position_risk": 5,
    },
    "P4": {  # 放量换手第三日反包
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 10,
        "divergence_support": 30,
        "active_attack": 10,
        "expectation_gap": 10,
        "position_risk": 5,
    },
    "P5": {  # 二板炸板第三日反包
        "market_sentiment": 15,
        "theme_status": 20,
        "launch_quality": 15,
        "divergence_support": 25,
        "active_attack": 15,
        "expectation_gap": 5,
        "position_risk": 5,
    },
    "P6": {  # 准涨停二次启动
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
    return math.floor(value * 100 + 0.5) / 100.0


def calc_chinext_limit_up_price(prev_close_raw: Optional[float]) -> Optional[float]:
    if prev_close_raw is None or prev_close_raw <= 0:
        return None
    return round_half_up_2(prev_close_raw * 1.20)


def calc_clv(
    high_raw: Optional[float], low_raw: Optional[float], close_raw: Optional[float]
) -> Optional[float]:
    if high_raw is None or low_raw is None or close_raw is None:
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
    loss_rate = 1.0 - win_rate
    cost = 0.0 if costs_already_deducted else max(0.0, transaction_cost_pct)
    return round(win_rate * avg_win_pct - loss_rate * abs(avg_loss_pct) - cost, 4)


def safe_float(val: Any) -> Optional[float]:
    if val is None or (isinstance(val, float) and not math.isfinite(val)):
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def detect_patterns_on_bars(df: pd.DataFrame) -> pd.DataFrame:
    """
    在单只正常创业板股票的未复权日 K 上识别 P1-P6 形态信号（严格无未来函数）。
    列：date, open_raw, high_raw, low_raw, close_raw, volume, turnover_yuan, turnover_rate
    """
    work = df.sort_values("date").reset_index(drop=True).copy()
    work["prev_close_raw"] = work["close_raw"].shift(1)
    work["limit_up_raw"] = work["prev_close_raw"].apply(
        lambda x: calc_chinext_limit_up_price(None if pd.isna(x) else float(x))
    )
    work["limit_down_raw"] = work["prev_close_raw"].apply(
        lambda x: None if pd.isna(x) or float(x) <= 0 else round_half_up_2(float(x) * 0.80)
    )
    work["pct_chg"] = (work["close_raw"] - work["prev_close_raw"]) / work["prev_close_raw"] * 100.0
    work["hit_limit"] = work["high_raw"] >= (work["limit_up_raw"] - 0.005)
    work["sealed_limit"] = work["close_raw"] >= (work["limit_up_raw"] - 0.005)
    work["sealed_limit_down"] = work["close_raw"] <= (work["limit_down_raw"] + 0.005)
    work["blown_limit"] = work["hit_limit"] & (~work["sealed_limit"])
    work["is_one_word"] = (work["low_raw"] >= (work["limit_up_raw"] - 0.005)) & work["sealed_limit"]
    work["clv"] = [
        calc_clv(safe_float(h), safe_float(l), safe_float(c))
        for h, l, c in zip(work["high_raw"], work["low_raw"], work["close_raw"])
    ]
    work["vol_ma5"] = work["volume"].rolling(5).mean().shift(1)
    work["vol_mult_5d"] = work["volume"] / work["vol_ma5"]
    work["vol_ratio_prev"] = work["volume"] / work["volume"].shift(1)

    prev_hit = work["hit_limit"].shift(1).fillna(False)
    prev_sealed = work["sealed_limit"].shift(1).fillna(False)
    prev2_sealed = work["sealed_limit"].shift(2).fillna(False)
    prev_pct = work["pct_chg"].shift(1).fillna(0.0)
    pre_start_close = work["close_raw"].shift(2)
    start_close = work["close_raw"].shift(1)

    work["gain_retention_pct"] = [
        calc_gain_retention_rate(safe_float(p), safe_float(s), safe_float(c))
        for p, s, c in zip(pre_start_close, start_close, work["close_raw"])
    ]

    # 排除上市前 10 个交易日（前 5 日无涨跌幅限制 + 防止新股噪声）
    mature_mask = pd.Series(range(len(work)), index=work.index) >= 10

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
    work["sig_P6"] = (
        mature_mask
        & (prev_pct >= 10.0)
        & (~prev_hit)
        & (~work["hit_limit"])
        & (work["gain_retention_pct"].fillna(-999.0) >= 50.0)
    )
    return work


@dataclass
class PatternBacktestSummary:
    pattern_id: str
    pattern_name: str
    window_kind: str  # "train" | "val" | "oos"
    start_date: str
    end_date: str
    signal_count: int
    valid_sample_count: int
    simulated_fill_rate_pct: Optional[float]
    signal_success_rate_pct: Optional[float]
    trade_win_rate_pct: Optional[float]
    avg_win_pct: Optional[float]
    avg_loss_pct: Optional[float]
    net_payoff_ratio: Optional[float]
    net_ev_pct: Optional[float]
    max_drawdown_pct: Optional[float]
    tail_loss_pct: Optional[float]


def backtest_pattern_window(
    bars_by_code: Dict[str, pd.DataFrame],
    pattern_id: str,
    window_kind: str,
    start_date: str,
    end_date: str,
    hold_days: int = 2,
    round_trip_cost_pct: float = 0.25,
    max_open_gap_pct: float = 8.0,
) -> PatternBacktestSummary:
    """
    严格 T+1、无未来函数、未复权开盘可成交检验：
    - 信号在 t 日收盘确认；
    - 入场在 t+1 开盘（一字涨停或高开超 max_open_gap_pct 记为不可成交）；
    - 出场在 t+1+hold_days 收盘（严守 T+1，绝不用盘中最高价冒充收益）；
    - 盈利与亏损均单次扣除 round_trip_cost_pct（手续费+滑点），严防重复扣费。
    """
    sig_col = f"sig_{pattern_id}"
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
            signal_count += 1
            entry_idx = idx + 1
            exit_idx = entry_idx + max(1, hold_days)
            if exit_idx >= len(df):
                continue

            entry_bar = df.iloc[entry_idx]
            exit_bar = df.iloc[exit_idx]
            prev_close = float(row["close_raw"])
            entry_open = float(entry_bar["open_raw"])
            entry_low = float(entry_bar["low_raw"])
            entry_close = float(entry_bar["close_raw"])
            exit_close = float(exit_bar["close_raw"])
            if prev_close <= 0 or entry_open <= 0:
                continue

            entry_limit = calc_chinext_limit_up_price(prev_close) or float("inf")
            # 形态本身是否走成（仅作信号口径，绝不等同于交易胜率）
            signal_success_flags.append(entry_close >= prev_close * 1.05)

            open_gap_pct = (entry_open - prev_close) / prev_close * 100.0
            if entry_low >= entry_limit - 0.005 or open_gap_pct > max_open_gap_pct:
                continue

            gross_ret_pct = (exit_close - entry_open) / entry_open * 100.0
            net_ret_pct = gross_ret_pct - round_trip_cost_pct
            fillable_trades.append((str(entry_bar["date"])[:10], net_ret_pct))

    valid_n = len(fillable_trades)
    if signal_count == 0:
        return PatternBacktestSummary(
            pattern_id, PATTERN_NAMES[pattern_id], window_kind, start_date, end_date,
            0, 0, None, None, None, None, None, None, None, None, None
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
            None, None, None, None, None, None, None
        )

    # 按交易日期排序计算等权顺序净值最大回撤
    fillable_trades.sort(key=lambda x: x[0])
    returns = [r for _, r in fillable_trades]
    wins = [r for r in returns if r > 0]
    losses = [r for r in returns if r <= 0]
    win_rate_ratio = len(wins) / valid_n
    avg_win = round(float(np.mean(wins)), 2) if wins else 0.0
    avg_loss = round(abs(float(np.mean(losses))), 2) if losses else 0.0
    payoff = round(avg_win / avg_loss, 2) if avg_loss > 0 else None
    net_ev = calc_net_ev(win_rate_ratio, avg_win, avg_loss, round_trip_cost_pct, True)

    equity = 100.0
    peak = 100.0
    max_dd = 0.0
    for r in returns:
        equity *= 1.0 + r / 100.0
        peak = max(peak, equity)
        max_dd = max(max_dd, (peak - equity) / peak * 100.0)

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
        avg_win_pct=avg_win,
        avg_loss_pct=avg_loss,
        net_payoff_ratio=payoff,
        net_ev_pct=net_ev,
        max_drawdown_pct=round(max_dd, 2),
        tail_loss_pct=round(min(returns), 2),
    )


def fetch_chinext_universe_akshare(limit: int) -> Tuple[List[Dict[str, Any]], Dict[str, Any], str]:
    """
    通过 AKShare 获取创业板正常交易股票快照列表（自动剔除 ST、停牌、无成交个股），
    同时计算全创业板真实当日情绪统计。
    """
    import akshare as ak  # type: ignore

    spot_df: Optional[pd.DataFrame] = None
    source_name = ""
    errors: List[str] = []

    # 首选东方财富 A 股全市场实时/盘后快照（一次拿到全部 300/301 市值、成交额、换手率）
    try:
        raw = ak.stock_zh_a_spot_em()
        if raw is not None and not raw.empty:
            spot_df = raw
            source_name = "akshare:eastmoney_spot"
    except Exception as exc:
        errors.append(f"eastmoney_spot: {exc}")

    # 兜底：新浪全市场行情（AKShare 1.20.46+ 更名为 stock_zh_a_spot_sina）
    if spot_df is None:
        try:
            sina_fn = getattr(ak, "stock_zh_a_spot_sina", None) or getattr(ak, "stock_zh_a_spot", None)
            if sina_fn is not None:
                raw = sina_fn()
                if raw is not None and not raw.empty:
                    spot_df = raw
                    source_name = "akshare:sina_spot"
        except Exception as exc:
            errors.append(f"sina_spot: {exc}")

    if spot_df is None:
        raise RuntimeError("无法获取创业板实时/盘后列表: " + " | ".join(errors))

    # 统一列名兼容东财/新浪
    col_code = "代码" if "代码" in spot_df.columns else "symbol"
    col_name = "名称" if "名称" in spot_df.columns else "name"
    col_price = "最新价" if "最新价" in spot_df.columns else "trade"
    col_pct = "涨跌幅" if "涨跌幅" in spot_df.columns else "changepercent"
    col_amount = "成交额" if "成交额" in spot_df.columns else "amount"
    col_turnover = "换手率" if "换手率" in spot_df.columns else "turnoverratio"
    col_total_cap = "总市值" if "总市值" in spot_df.columns else None
    col_float_cap = "流通市值" if "流通市值" in spot_df.columns else None

    df = spot_df.copy()
    df["_symbol"] = df[col_code].astype(str).str.replace(r"[^0-9]", "", regex=True)
    df["_name"] = df[col_name].astype(str).str.strip()
    df["_price"] = pd.to_numeric(df[col_price], errors="coerce")
    df["_pct"] = pd.to_numeric(df[col_pct], errors="coerce")
    df["_amount"] = pd.to_numeric(df[col_amount], errors="coerce")
    df["_turnover"] = pd.to_numeric(df[col_turnover], errors="coerce") if col_turnover in df.columns else np.nan
    df["_total_cap"] = pd.to_numeric(df[col_total_cap], errors="coerce") if col_total_cap else np.nan
    df["_float_cap"] = pd.to_numeric(df[col_float_cap], errors="coerce") if col_float_cap else np.nan

    all_market_turnover_billion = safe_float(df["_amount"].sum() / 1e8)

    cyb = df[df["_symbol"].str.startswith(("300", "301"))].copy()
    cyb_normal = cyb[(~cyb["_name"].str.upper().str.contains("ST")) & (cyb["_amount"] > 0)].copy()

    cyb_turnover_billion = safe_float(cyb_normal["_amount"].sum() / 1e8)
    cyb_share_pct = (
        round((cyb_turnover_billion / all_market_turnover_billion) * 100.0, 2)
        if cyb_turnover_billion is not None and all_market_turnover_billion and all_market_turnover_billion > 0
        else None
    )

    sentiment = {
        "total_chinext_active": int(len(cyb_normal)),
        "up_count": int((cyb_normal["_pct"] > 0).sum()),
        "down_count": int((cyb_normal["_pct"] < 0).sum()),
        "flat_count": int((cyb_normal["_pct"] == 0).sum()),
        "up_over_10_pct_count": int((cyb_normal["_pct"] >= 10.0).sum()),
        "down_over_10_pct_count": int((cyb_normal["_pct"] <= -10.0).sum()),
        "limit_up_approx_count": int((cyb_normal["_pct"] >= 19.5).sum()),
        "limit_down_approx_count": int((cyb_normal["_pct"] <= -19.5).sum()),
        "chinext_turnover_billion": round(cyb_turnover_billion, 2) if cyb_turnover_billion else None,
        "all_market_turnover_billion": round(all_market_turnover_billion, 2) if all_market_turnover_billion else None,
        "chinext_turnover_share_pct": cyb_share_pct,
    }

    # 按成交活跃度排序选取研究样本（limit=0 表示全创业板）
    cyb_normal = cyb_normal.sort_values("_amount", ascending=False)
    if limit > 0:
        cyb_normal = cyb_normal.head(limit)

    universe: List[Dict[str, Any]] = []
    for _, r in cyb_normal.iterrows():
        sym = str(r["_symbol"])
        universe.append(
            {
                "code": f"{sym}.SZ",
                "symbol": sym,
                "name": str(r["_name"]),
                "latest_price": safe_float(r["_price"]),
                "change_pct": safe_float(r["_pct"]),
                "daily_turnover_billion": round(float(r["_amount"]) / 1e8, 3) if pd.notna(r["_amount"]) else None,
                "turnover_rate_pct": safe_float(r["_turnover"]),
                "total_market_cap_billion": round(float(r["_total_cap"]) / 1e8, 2)
                if pd.notna(r["_total_cap"]) and float(r["_total_cap"]) > 0
                else None,
                "float_market_cap_billion": round(float(r["_float_cap"]) / 1e8, 2)
                if pd.notna(r["_float_cap"]) and float(r["_float_cap"]) > 0
                else None,
            }
        )

    return universe, sentiment, source_name


def fetch_unadjusted_daily_bars_akshare(
    symbol: str, start_yyyymmdd: str, end_yyyymmdd: str
) -> Tuple[Optional[pd.DataFrame], str]:
    """
    拉取单只创业板股票真实未复权日 K（adjust=""）。
    优先东方财富历史接口，失败自动回退腾讯公开日 K 接口（同样为未复权真实价格）。
    """
    import akshare as ak  # type: ignore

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

    return None, "unavailable"


def fetch_unadjusted_daily_bars_fuyao(
    codes: List[str], start_ms: int, end_ms: int, api_key: str, base_url: str
) -> Dict[str, pd.DataFrame]:
    """当已配置 HITHINK_FINANCE_API_KEY 时，优先按 10 只/批拉取同花顺官方未复权日 K。"""
    results: Dict[str, pd.DataFrame] = {}
    url = f"{base_url.rstrip('/')}/api/a-share/prices/historical-batch"
    headers = {"Accept": "application/json", "X-api-key": api_key}

    for i in range(0, len(codes), 10):
        batch = codes[i : i + 10]
        try:
            resp = requests.get(
                url,
                params={
                    "thscodes": ",".join(batch),
                    "interval": "1d",
                    "start": str(start_ms),
                    "end": str(end_ms),
                    "adjust": "none",
                },
                headers=headers,
                timeout=12,
            )
            payload = resp.json()
            if resp.status_code != 200 or payload.get("code") != 0:
                continue
            for group in payload.get("data", {}).get("item", []):
                code = str(group.get("thscode", "")).upper()
                rows = []
                for b in group.get("item", []):
                    dms = b.get("date_ms")
                    if dms is None:
                        continue
                    d_str = datetime.fromtimestamp(dms / 1000.0, tz=timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
                    rows.append(
                        {
                            "date": d_str,
                            "open_raw": safe_float(b.get("open_price")),
                            "high_raw": safe_float(b.get("high_price")),
                            "low_raw": safe_float(b.get("low_price")),
                            "close_raw": safe_float(b.get("close_price")),
                            "volume": safe_float(b.get("volume")),
                            "turnover_yuan": safe_float(b.get("turnover")),
                            "turnover_rate": np.nan,
                        }
                    )
                if rows:
                    df = pd.DataFrame(rows).dropna(
                        subset=["date", "open_raw", "high_raw", "low_raw", "close_raw", "volume"]
                    )
                    if not df.empty:
                        results[code] = df
        except Exception:
            continue
    return results


def fetch_tencent_chinext_fallback_universe(limit: int) -> Tuple[List[Dict[str, Any]], Dict[str, Any], str]:
    """
    轻量级纯 HTTP 兜底：若东方财富/新浪全市场接口暂时限流，使用同花顺/内置高活跃创业板代表池并通过腾讯日K直连拉取真实行情。
    严格标注统计范围（核心活跃样本池，非全创业板 1350 只），绝不冒充全市场。
    """
    # 45 只跨行业高流动性创业板真实成分代码（均剔除 ST）
    seed_codes = [
        ("300750", "宁德时代"), ("300059", "东方财富"), ("300308", "中际旭创"), ("300502", "新易盛"),
        ("300760", "迈瑞医疗"), ("300124", "汇川技术"), ("300274", "阳光电源"), ("300394", "天孚通信"),
        ("300014", "亿纬锂能"), ("300418", "昆仑万维"), ("300476", "胜宏科技"), ("300628", "亿联网络"),
        ("300033", "同花顺"), ("300454", "深信服"), ("300496", "中科创达"), ("300433", "蓝思科技"),
        ("300751", "迈为股份"), ("300223", "北京君正"), ("300661", "圣邦股份"), ("300782", "卓胜微"),
        ("300316", "晶盛机电"), ("300122", "智飞生物"), ("300015", "爱尔眼科"), ("300347", "泰格医药"),
        ("300003", "乐普医疗"), ("300408", "三环集团"), ("300450", "先导智能"), ("300896", "爱美客"),
        ("300979", "华利集团"), ("300999", "金龙鱼"), ("300142", "沃森生物"), ("300251", "光线传媒"),
        ("300024", "机器人"), ("300474", "景嘉微"), ("300364", "中文在线"), ("300339", "润和软件"),
        ("300085", "银之杰"), ("300253", "卫宁健康"), ("300170", "汉得信息"), ("300674", "宇信科技"),
        ("300567", "精测电子"), ("300604", "长川科技"), ("300724", "捷佳伟创"), ("300803", "指南针"),
        ("301269", "华大九天"),
    ]
    picked = seed_codes[: limit if limit > 0 else len(seed_codes)]
    universe = [
        {
            "code": f"{sym}.SZ",
            "symbol": sym,
            "name": name,
            "latest_price": None,
            "change_pct": None,
            "daily_turnover_billion": None,
            "turnover_rate_pct": None,
            "total_market_cap_billion": None,
            "float_market_cap_billion": None,
        }
        for sym, name in picked
    ]
    sentiment = {
        "total_chinext_active": len(universe),
        "up_count": None,
        "down_count": None,
        "flat_count": None,
        "up_over_10_pct_count": None,
        "down_over_10_pct_count": None,
        "limit_up_approx_count": None,
        "limit_down_approx_count": None,
        "chinext_turnover_billion": None,
        "all_market_turnover_billion": None,
        "chinext_turnover_share_pct": None,
    }
    return universe, sentiment, "fallback_seed_universe:45_chinext_liquid"


def fetch_tencent_daily_bars_direct(symbol: str, count: int = 320) -> Tuple[Optional[pd.DataFrame], str]:
    """直连腾讯公开日 K 接口（未复权，不依赖东财反爬），用于真实历史回测兜底"""
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sz{symbol},day,,,{count},"
    try:
        resp = requests.get(url, timeout=8)
        data = resp.json()
        node = data.get("data", {}).get(f"sz{symbol}", {})
        klines = node.get("day") or []
        if not klines:
            return None, "unavailable"
        rows = []
        for k in klines:
            if len(k) < 6:
                continue
            rows.append(
                {
                    "date": str(k[0])[:10],
                    "open_raw": safe_float(k[1]),
                    "close_raw": safe_float(k[2]),
                    "high_raw": safe_float(k[3]),
                    "low_raw": safe_float(k[4]),
                    "volume": safe_float(k[5]),
                    "turnover_yuan": np.nan,
                    "turnover_rate": np.nan,
                }
            )
        df = pd.DataFrame(rows).dropna(
            subset=["date", "open_raw", "high_raw", "low_raw", "close_raw", "volume"]
        )
        if not df.empty:
            return df, "tencent_public:unadjusted_daily"
    except Exception:
        pass
    return None, "unavailable"


def run_pipeline(limit: int, lookback_days: int, hold_days: int, output_path: Path) -> Dict[str, Any]:
    root_dir = Path(__file__).resolve().parents[2]
    load_dotenv(root_dir / ".env.local")

    api_key = (os.getenv("HITHINK_FINANCE_API_KEY") or os.getenv("THS_API_TOKEN") or "").strip()
    base_url = (os.getenv("THS_API_BASE_URL") or "https://fuyao.aicubes.cn").strip()

    # 1. 获取创业板研究样本池
    try:
        universe, sentiment, universe_source = fetch_chinext_universe_akshare(limit)
    except Exception as exc:
        print(f"[WARN] AKShare 全市场快照暂不可用({exc})，自动切换高流动性创业板 45 样本池直连腾讯真实未复权日K。", file=sys.stderr)
        universe, sentiment, universe_source = fetch_tencent_chinext_fallback_universe(limit)

    end_dt = datetime.now(timezone(timedelta(hours=8)))
    # 留足约 420 自然日以覆盖 >= 250 个交易日（含训练/验证/样本外）
    start_dt = end_dt - timedelta(days=max(420, int(lookback_days * 1.75)))
    start_yyyymmdd = start_dt.strftime("%Y%m%d")
    end_yyyymmdd = end_dt.strftime("%Y%m%d")

    bars_by_code: Dict[str, pd.DataFrame] = {}
    used_sources: set[str] = {universe_source}

    # 2. 若有同花顺官方 API Key，优先从同花顺拉取未复权日 K
    if api_key:
        ths_bars = fetch_unadjusted_daily_bars_fuyao(
            [u["code"] for u in universe],
            int(start_dt.timestamp() * 1000),
            int(end_dt.timestamp() * 1000),
            api_key,
            base_url,
        )
        for code, df in ths_bars.items():
            bars_by_code[code] = detect_patterns_on_bars(df)
        if ths_bars:
            used_sources.add("hithink_fuyao:historical_batch_unadjusted")

    # 3. 缺失部分通过 AKShare / 腾讯公开未复权日 K 补齐
    for item in universe:
        code = item["code"]
        if code in bars_by_code:
            continue
        df, src = fetch_unadjusted_daily_bars_akshare(item["symbol"], start_yyyymmdd, end_yyyymmdd)
        if df is None:
            df, src = fetch_tencent_daily_bars_direct(item["symbol"], count=320)
        if df is not None and len(df) >= 30:
            bars_by_code[code] = detect_patterns_on_bars(df)
            used_sources.add(src)
        time.sleep(0.03)

    if not bars_by_code:
        raise RuntimeError("未能采集到任何真实创业板未复权历史日 K，按规范中止输出（严禁虚构回测）。")

    # 4. 从真实历史日 K 推导统一交易日历，切分 训练期(50%) / 验证期(20%) / 样本外OOS(30%)
    all_dates = sorted(
        {str(d)[:10] for df in bars_by_code.values() for d in df["date"].tolist()}
    )
    if len(all_dates) > lookback_days:
        all_dates = all_dates[-lookback_days:]

    n_dates = len(all_dates)
    train_end_idx = max(1, int(n_dates * 0.5))
    val_end_idx = max(train_end_idx + 1, int(n_dates * 0.7))

    train_start, train_end = all_dates[0], all_dates[train_end_idx - 1]
    val_start, val_end = all_dates[train_end_idx], all_dates[val_end_idx - 1]
    oos_start, oos_end = all_dates[val_end_idx], all_dates[-1]
    latest_trade_date = all_dates[-1]

    # 若使用兜底样本池，基于 latest_trade_date 真实收盘补算样本池情绪
    if sentiment.get("up_count") is None:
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
        sentiment.update(
            {
                "total_chinext_active": len(bars_by_code),
                "up_count": ups,
                "down_count": downs,
                "flat_count": flats,
                "up_over_10_pct_count": over10,
                "down_over_10_pct_count": down10,
                "limit_up_approx_count": lu,
                "limit_down_approx_count": ld,
            }
        )

    # 5. 运行 6 大模式的 样本外(OOS) 与 全窗口 真实回测
    oos_summaries: List[Dict[str, Any]] = []
    full_summaries: List[Dict[str, Any]] = []
    for pid in PATTERN_WEIGHTS.keys():
        oos_res = backtest_pattern_window(
            bars_by_code, pid, "oos", oos_start, oos_end, hold_days=hold_days
        )
        full_res = backtest_pattern_window(
            bars_by_code, pid, "full", train_start, oos_end, hold_days=hold_days
        )
        oos_summaries.append(asdict(oos_res))
        full_summaries.append(asdict(full_res))

    # 6. 扫描最新完成交易日（latest_trade_date）触发 P1–P6 的真实候选
    meta_by_code = {u["code"]: u for u in universe}
    latest_candidates: List[Dict[str, Any]] = []
    for code, df in bars_by_code.items():
        sub = df[df["date"] == latest_trade_date]
        if sub.empty:
            continue
        row = sub.iloc[-1]
        matched = [pid for pid in PATTERN_WEIGHTS.keys() if bool(row.get(f"sig_{pid}"))]
        if not matched:
            continue
        u = meta_by_code.get(code, {})
        for pid in matched:
            latest_candidates.append(
                {
                    "code": code,
                    "name": u.get("name", code),
                    "pattern_id": pid,
                    "pattern_name": PATTERN_NAMES[pid],
                    "trade_date": latest_trade_date,
                    "close_raw": safe_float(row["close_raw"]),
                    "pct_chg": round(float(row["pct_chg"]), 2) if pd.notna(row["pct_chg"]) else None,
                    "clv": safe_float(row["clv"]),
                    "gain_retention_pct": safe_float(row["gain_retention_pct"]),
                    "vol_mult_5d": round(float(row["vol_mult_5d"]), 2) if pd.notna(row["vol_mult_5d"]) else None,
                    "vol_ratio_prev": round(float(row["vol_ratio_prev"]), 2) if pd.notna(row["vol_ratio_prev"]) else None,
                    "turnover_rate_pct": u.get("turnover_rate_pct"),
                    "float_market_cap_billion": u.get("float_market_cap_billion"),
                    "daily_turnover_billion": u.get("daily_turnover_billion"),
                }
            )

    result = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "latest_trade_date": latest_trade_date,
        "data_sources": sorted(used_sources),
        "universe_scope": f"创业板正常交易活跃样本（实采 {len(bars_by_code)} 只 / 请求上限 {limit if limit > 0 else '全量'}）",
        "trading_days_covered": n_dates,
        "walk_forward_split": {
            "train": {"start": train_start, "end": train_end},
            "val": {"start": val_start, "end": val_end},
            "oos": {"start": oos_start, "end": oos_end},
        },
        "backtest_assumptions": {
            "price_basis": "未复权真实行情（用于涨停价、一字判定与 T+1 开盘/收盘模拟）",
            "entry_rule": "信号确认后 T+1 开盘模拟成交；剔除开盘一字涨停及高开超过 8% 的不可成交样本",
            "exit_rule": f"遵守 A 股 T+1 规则，持仓 {hold_days} 个交易日后收盘退出（严禁用最高价冒充收益）",
            "round_trip_cost_pct": 0.25,
            "costs_double_deduction_guard": True,
        },
        "chinext_sentiment": sentiment,
        "oos_backtest_by_pattern": oos_summaries,
        "full_window_backtest_by_pattern": full_summaries,
        "latest_day_candidates": latest_candidates,
        "data_gaps": [
            "分钟级首次封板时间（10:30前）与盘中开板次数需 Tick/分钟线接口补充，当前基于日K形态与未复权涨停价识别",
            "题材归属与公告催化须结合人工/巨潮公告二次核验后方可进入正式研究池",
        ],
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="晴盘 · 创业板 20CM 真实数据扫描与样本外净 EV 回测")
    parser.add_argument("--mode", choices=["check", "run"], default="run")
    parser.add_argument("--limit", type=int, default=80, help="按成交额选取创业板前 N 只（0 表示全创业板）")
    parser.add_argument("--lookback-days", type=int, default=240, help="回测覆盖交易日数（推荐 120-250）")
    parser.add_argument("--hold-days", type=int, default=2, help="模拟持股交易日数（遵守 T+1）")
    parser.add_argument(
        "--output",
        default=str(Path(__file__).resolve().parents[2] / "data" / "research" / "chinext-20cm-latest.json"),
    )
    args = parser.parse_args()

    if args.mode == "check":
        print(json.dumps({"status": "ok", "patterns": list(PATTERN_WEIGHTS.keys())}, ensure_ascii=False))
        return

    res = run_pipeline(args.limit, args.lookback_days, args.hold_days, Path(args.output))
    summary = {
        "latest_trade_date": res["latest_trade_date"],
        "universe_scope": res["universe_scope"],
        "trading_days_covered": res["trading_days_covered"],
        "data_sources": res["data_sources"],
        "oos_window": res["walk_forward_split"]["oos"],
        "latest_candidates_count": len(res["latest_day_candidates"]),
        "oos_backtest_by_pattern": res["oos_backtest_by_pattern"],
        "output_file": args.output,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
