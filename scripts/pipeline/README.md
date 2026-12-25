# 晴盘 · 盘后批处理扫描与回测管道（Python Scaffold）

本目录用于承接 Vercel Serverless 无法直接执行的**全市场/全创业板盘后扫描**与 **120–250 个交易日样本外回测**任务，结果通过 JSON 或 Supabase 写回数据库供 Web 看板读取。

## 核心纪律（与统一研究规范一致）
- **双轨行情**：涨停价、是否触板/炸板、止盈止损一律使用**未复权行情（`*_raw`）**；跨除权日长周期涨幅按前复权校验。
- **零未来函数 & T+1**：信号在 `D0/D1` 收盘后冻结，模拟入场在次日开盘，剔除一字涨停及高开超过接受上限的不可成交样本，出场至少在 `T+1` 以后。
- **口径分离**：严格分列 `signal_success_rate_pct`（形态成功率）、`simulated_fill_rate_pct`（模拟成交率）与 `trade_win_rate_pct` / `net_ev_pct`（可成交样本扣费后净期望收益），严防重复扣费。

## 本地运行（Windows PowerShell）

```powershell
Set-Location "C:\Users\Administrator\.gemini\antigravity\scratch\a-share-screener\scripts\pipeline"
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python chinext_20cm_engine.py --mode check
```

后续接入真实数据步骤：
1. 在项目根目录 `.env.local` 配置 `HITHINK_FINANCE_API_KEY`（主行情）与 Supabase 连接串；
2. 对全创业板历史未复权日 K 与市值/换手率字段，可通过 `akshare` 拉取公开历史数据并标注 `data_source="akshare_public_unadjusted"` 落库；
3. 可配置 GitHub Actions 在每个交易日北京时间 `15:35` 自动跑完情绪统计、形态扫描与昨日预测 T+1 实盘校验。
