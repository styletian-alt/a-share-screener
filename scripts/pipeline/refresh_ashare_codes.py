"""
刷新沪深交易所官方全量 A 股代码表 -> data/research/a-share-codes.json
来源：深交所(ak.stock_info_sz_name_code) + 上交所主板/科创板(ak.stock_info_sh_name_code)
用于全市场 5,200+ 只标的动态初筛（零静态 72 股池上限、零期末涨幅前视偏差）。
"""
import json
from datetime import datetime, timezone
from pathlib import Path
import akshare as ak


def main() -> None:
    sz = ak.stock_info_sz_name_code(symbol="A股列表")
    sh_main = ak.stock_info_sh_name_code(symbol="主板A股")
    sh_kcb = ak.stock_info_sh_name_code(symbol="科创板")

    records = []
    seen = set()

    for _, r in sz.iterrows():
        sym = str(r["A股代码"]).strip().zfill(6)
        name = str(r["A股简称"]).strip()
        if not sym.isdigit() or len(sym) != 6:
            continue
        code = f"{sym}.SZ"
        if code in seen:
            continue
        seen.add(code)
        board = "CYB" if sym.startswith(("300", "301")) else "MAIN_SZ"
        records.append({"c": code, "s": sym, "n": name, "b": board})

    for _, r in sh_main.iterrows():
        sym = str(r["证券代码"]).strip().zfill(6)
        name = str(r["证券简称"]).strip()
        if not sym.isdigit() or len(sym) != 6:
            continue
        code = f"{sym}.SH"
        if code in seen:
            continue
        seen.add(code)
        records.append({"c": code, "s": sym, "n": name, "b": "MAIN_SH"})

    for _, r in sh_kcb.iterrows():
        sym = str(r["证券代码"]).strip().zfill(6)
        name = str(r["证券简称"]).strip()
        if not sym.isdigit() or len(sym) != 6:
            continue
        code = f"{sym}.SH"
        if code in seen:
            continue
        seen.add(code)
        records.append({"c": code, "s": sym, "n": name, "b": "KCB"})

    records.sort(key=lambda x: x["s"])
    out_path = Path(__file__).resolve().parents[2] / "data" / "research" / "a-share-codes.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "sources": ["szse_official_a_list", "sse_official_main_and_star_list"],
        "count": len(records),
        "items": records,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({"count": len(records), "bytes": out_path.stat().st_size, "path": str(out_path)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
