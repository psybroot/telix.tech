"""Runs on each device: trains on local data, returns only the weights."""
from flwr.app import ArrayRecord, Context, Message, MetricRecord, RecordDict
from flwr.clientapp import ClientApp

from telixfl.task import local_data, loss, train

app = ClientApp()


def _setup(msg: Message, context: Context):
    w = msg.content["arrays"].to_numpy_ndarrays()[0]
    X, y = local_data(int(context.node_config.get("partition-id", 0)))
    return w, X, y


@app.train()
def fit(msg: Message, context: Context):
    w, X, y = _setup(msg, context)
    cfg = context.run_config
    w = train(w, X, y, int(cfg["local-steps"]), float(cfg["learning-rate"]))
    metrics = MetricRecord({"train_loss": loss(w, X, y), "num-examples": len(y)})
    return Message(content=RecordDict({"arrays": ArrayRecord([w]), "metrics": metrics}), reply_to=msg)


@app.evaluate()
def evaluate(msg: Message, context: Context):
    w, X, y = _setup(msg, context)
    metrics = MetricRecord({"eval_loss": loss(w, X, y), "num-examples": len(y)})
    return Message(content=RecordDict({"metrics": metrics}), reply_to=msg)
