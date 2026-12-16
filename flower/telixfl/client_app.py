"""Runs on each device: trains on its own digits, returns only the weights."""
from flwr.app import ArrayRecord, Context, Message, MetricRecord, RecordDict
from flwr.clientapp import ClientApp

from telixfl.task import accuracy, local_data, loss, test_data, train, zeros

app = ClientApp()


def _part(context: Context):
    cfg = context.node_config
    return int(cfg.get("partition-id", 0)), int(cfg.get("num-partitions", 3))


@app.train()
def fit(msg: Message, context: Context):
    W = msg.content["arrays"].to_numpy_ndarrays()[0]
    X, y = local_data(*_part(context))
    cfg = context.run_config
    W = train(W, X, y, int(cfg["local-steps"]), float(cfg["learning-rate"]))
    metrics = MetricRecord({"train_loss": loss(W, X, y), "num-examples": len(y)})
    return Message(content=RecordDict({"arrays": ArrayRecord([W]), "metrics": metrics}), reply_to=msg)


@app.evaluate()
def evaluate(msg: Message, context: Context):
    """Score the shared model, and, for comparison, a model this device trained alone."""
    W = msg.content["arrays"].to_numpy_ndarrays()[0]
    pid, n = _part(context)
    X, y = local_data(pid, n)
    Xt, yt = test_data()
    if "solo" not in context.state.metric_records:
        cfg = context.run_config
        steps = int(cfg["local-steps"]) * int(cfg["num-server-rounds"])
        alone = train(zeros(), X, y, steps, float(cfg["learning-rate"]))
        context.state.metric_records["solo"] = MetricRecord({"acc": accuracy(alone, Xt, yt)})
    metrics = MetricRecord({
        "accuracy": accuracy(W, Xt, yt),
        "solo-accuracy": context.state.metric_records["solo"]["acc"],
        "partition-id": pid,
        "num-partitions": n,
        "num-examples": len(yt),
    })
    return Message(content=RecordDict({"metrics": metrics}), reply_to=msg)
