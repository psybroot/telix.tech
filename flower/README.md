# Federated learning across your Telix devices (Flower)

Train one model across your devices without moving their data. Each device trains on what it
holds; only the model's weights travel, through encrypted Telix tunnels, to the device that
averages them. This uses [Flower](https://flower.ai) unchanged: Telix just carries its traffic,
through home routers and across cities, with no ports to open.

`telixfl` is a small example: each device fits a linear model to its own (synthetic) data, and
Flower's FedAvg combines them over 5 rounds.

## Run it on your devices

On the coordinating machine (e.g. the home Mac mini):
```bash
pip install flwr
flower-superlink --insecure                     # Flower's coordinator, on port 8000
TELIX_URL=https://telix.tech TELIX_EXPOSE=8000 node node/telix-node.mjs --invite 2
```
On each other device (laptop, desktop…), with one of the printed invite links:
```bash
TELIX_URL=https://telix.tech TELIX_FORWARD="18000=Mac mini:8000" node node/telix-node.mjs --join "<invite>"
flower-supernode --insecure --superlink 127.0.0.1:18000 --node-config "partition-id=0"
```
Then, on the coordinator, add the local SuperLink to `~/.flwr/config.toml`:
```toml
[superlink.telix]
address = "127.0.0.1:8000"
insecure = true
```
and start the run:
```bash
flwr run flower telix --stream
```
`--insecure` is fine here: Flower's own connection only goes to localhost, and Telix encrypts
everything between devices end to end.
