"""The shared task: fit y = X·w on data that never leaves each device.

Each device stands in for someone's phone or computer holding private data.
Here the data is synthetic (seeded per device) so the demo is reproducible;
in a real app it would be photos, notes or sensor readings on that device.
"""
import numpy as np

TRUE_W = np.array([2.0, -1.0, 0.5])


def local_data(partition_id: int, n: int = 200):
    rng = np.random.default_rng(1000 + partition_id)
    # Different devices see differently distributed data (non-IID).
    X = rng.normal(loc=partition_id * 0.5, size=(n, 3))
    y = X @ TRUE_W + rng.normal(scale=0.1, size=n)
    return X, y


def loss(w, X, y) -> float:
    return float(np.mean((X @ w - y) ** 2))


def train(w, X, y, steps: int, lr: float):
    for _ in range(steps):
        w = w - lr * 2 * X.T @ (X @ w - y) / len(y)
    return w
