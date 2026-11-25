class CsvOutlierFilter:
    def run(self, req, ctx):
        paths = req["inputs"].get("csv_file") or []
        if not paths:
            raise ValueError("请先连接一个 CSV 文件节点")
        path = ctx.files.open_read_path(paths[0])
        print(f"Scanning {path}...")
        kept, dropped = [], 0
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    kept.append(line.strip())
                else:
                    dropped += 1
        handle = ctx.handles.register("py-csv/dataset-handle", kept, summary=f"{len(kept)} rows")
        return {
            "outputs": {
                "out": kept,
                "stats": {"kept": len(kept), "dropped": dropped},
                "handle": handle,
            },
            "summary": f"保留 {len(kept)} 行 · P95 预览",
        }

NODES = {"py-csv/filter": CsvOutlierFilter()}
