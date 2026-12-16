"""Runs on the coordinating device (e.g. the home Mac mini): averages the weights."""
import json

from flwr.app import ArrayRecord, Context, MetricRecord, RecordDict
from flwr.serverapp import Grid, ServerApp
from flwr.serverapp.strategy import FedAvg

from telixfl.task import CLASSES, FEATURES, digits_for, zeros

app = ServerApp()
_solo: dict[int, tuple[float, int]] = {}  # partition-id -> (accuracy alone, num-partitions)


def _evaluate_metrics(replies: list[RecordDict], weight_key: str) -> MetricRecord:
    total = acc = 0.0
    for r in replies:
        m = next(iter(r.metric_records.values()))
        w = float(m[weight_key])
        total += w
        acc += w * float(m["accuracy"])
        _solo[int(m["partition-id"])] = (float(m["solo-accuracy"]), int(m["num-partitions"]))
    return MetricRecord({"accuracy": acc / total if total else 0.0})


@app.main()
def main(grid: Grid, context: Context) -> None:
    cfg = context.run_config
    rounds = int(cfg["num-server-rounds"])
    devices = int(cfg["min-devices"])
    print(f"Waiting for {devices} devices, then {rounds} rounds...", flush=True)
    result = FedAvg(
        min_train_nodes=devices, min_evaluate_nodes=devices, min_available_nodes=devices,
        evaluate_metrics_aggr_fn=_evaluate_metrics,
    ).start(grid=grid, initial_arrays=ArrayRecord([zeros()]), num_rounds=rounds)

    by_round = {r: float(m["accuracy"]) for r, m in result.evaluate_metrics_clientapp.items()}
    together = by_round[max(by_round)] if by_round else 0.0
    weights_kb = (FEATURES + 1) * CLASSES * 8 / 1024
    print("\nHandwritten digits, each device holding only some of them:", flush=True)
    print(f"  {'device':<8} {'its digits':<14} {'alone':>6}")
    for pid in sorted(_solo):
        acc, n = _solo[pid]
        print(f"  {pid:<8} {', '.join(map(str, digits_for(pid, n))):<14} {acc:>6.0%}")
    print(f"  {'together, through Telix':<23} {together:>6.0%}")
    print(f"  Accuracy by round: {', '.join(f'{by_round[r]:.0%}' for r in sorted(by_round))}")
    print(f"  Each round, each device sent {weights_kb:.1f} KB of weights; no images left any device.")
    print("TELIX_FL_RESULT " + json.dumps({
        "accuracy": round(together, 4),
        "alone": {str(p): round(a, 4) for p, (a, _) in sorted(_solo.items())},
        "rounds": [round(by_round[r], 4) for r in sorted(by_round)],
    }), flush=True)
