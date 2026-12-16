"""The shared task: recognise handwritten digits, from data that never leaves each device.

Each device stands in for someone's phone or computer holding its own private examples.
The data is scikit-learn's handwritten digits (8x8 pixels, 1,797 images), split so that
each device only ever sees some of the digits: with 3 devices, the first holds 0, 3, 6 and 9,
the second 1, 4 and 7, the third 2, 5 and 8. On its own, no device can learn to read all ten.
Together, through Telix, they can, and no image moves: only the model's weights do.

The model is a small softmax classifier in NumPy (650 numbers), so it trains in a second on
any machine, including an old Mac mini.
"""
import numpy as np
from sklearn.datasets import load_digits

CLASSES = 10
FEATURES = 64
SEED = 7
TEST_SIZE = 540  # held back from every device, to score the models fairly


def _all():
    d = load_digits()
    X, y = d.data / 16.0, d.target
    idx = np.random.default_rng(SEED).permutation(len(y))
    return X, y, idx[TEST_SIZE:], idx[:TEST_SIZE]


def digits_for(partition_id: int, num_partitions: int) -> list[int]:
    """The digits this device holds."""
    return [d for d in range(CLASSES) if d % num_partitions == partition_id]


def local_data(partition_id: int, num_partitions: int):
    """This device's own training examples: only its digits."""
    X, y, train_idx, _ = _all()
    mine = [i for i in train_idx if y[i] % num_partitions == partition_id]
    return X[mine], y[mine]


def test_data():
    """The same held-back examples of all ten digits on every device (a public benchmark)."""
    X, y, _, test_idx = _all()
    return X[test_idx], y[test_idx]


def zeros():
    return np.zeros((FEATURES + 1, CLASSES))


def _probs(W, X):
    z = np.hstack([X, np.ones((len(X), 1))]) @ W
    z -= z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def train(W, X, y, steps: int, lr: float):
    Xb = np.hstack([X, np.ones((len(X), 1))])
    Y = np.eye(CLASSES)[y]
    for _ in range(steps):
        W = W - lr * Xb.T @ (_probs(W, X) - Y) / len(y)
    return W


def loss(W, X, y) -> float:
    p = _probs(W, X)[np.arange(len(y)), y]
    return float(-np.mean(np.log(p + 1e-12)))


def accuracy(W, X, y) -> float:
    return float((_probs(W, X).argmax(axis=1) == y).mean())
