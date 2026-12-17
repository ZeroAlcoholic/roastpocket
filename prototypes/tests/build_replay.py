"""Rebuild the offline replay from the two original runs. No serial access."""
import csv
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE.parents[1] / "data" / "20261214-windows-el600"


def load_run(name):
    with (DATA / f"watch-20261214-{name}.csv").open(newline="") as stream:
        rows = list(csv.DictReader(stream))
    points = []
    for row in rows:
        h, m, s = map(int, row["time"].split(":"))
        seconds = h * 3600 + m * 60 + s
        if not points:
            start = seconds
        elif seconds - start <= points[-1][0]:
            raise ValueError(f"{name}: timestamps must increase")
        points.append([seconds - start, int(row["r257"])])
    return points


if __name__ == "__main__":
    runs = [load_run(name) for name in ("214346", "214210")]
    template = (HERE / "replay.template.html").read_text(encoding="utf8")
    page = template.replace("/*RUNS*/", json.dumps(runs, separators=(",", ":")))
    (HERE.parent / "EL600-replay.html").write_text(page, encoding="utf8")
