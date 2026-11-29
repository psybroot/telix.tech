"""Runs on the coordinating device (e.g. the home Mac mini): averages weights."""
import numpy as np
from flwr.app import ArrayRecord, Context
from flwr.serverapp import Grid, ServerApp
from flwr.serverapp.strategy import FedAvg

from telixfl.task import TRUE_W

app = ServerApp()


@app.main()
def main(grid: Grid, context: Context) -> None:
    rounds = int(context.run_config["num-server-rounds"])
    result = FedAvg(min_train_nodes=2, min_evaluate_nodes=2, min_available_nodes=2).start(
        grid=grid, initial_arrays=ArrayRecord([np.zeros(3)]), num_rounds=rounds,
    )
    w = result.arrays.to_numpy_ndarrays()[0]
    err = float(np.linalg.norm(w - TRUE_W))
    print(f"TELIX_FL_RESULT weights={np.round(w, 3).tolist()} distance_to_truth={err:.4f}", flush=True)
