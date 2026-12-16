# Federated learning across your Telix devices (Flower)

Train one model across your devices without moving their data. Each device learns from what it
holds; only the model's weights travel, through encrypted Telix tunnels, to the device that
averages them. This uses [Flower](https://flower.ai) unchanged: Telix just carries its traffic,
through home routers and across cities, with no ports to open and no VPN.

## The demo: handwritten digits no device can read alone

`telixfl` splits scikit-learn's handwritten digits (8x8 pixels) so that each device only ever
sees some of them. With three devices, the first holds 0, 3, 6 and 9, the second 1, 4 and 7, the
third 2, 5 and 8. Trained alone, each one reads about a third of a test set of all ten digits.
Trained together with Flower's FedAvg, through Telix, they read about 90%:

```
Handwritten digits, each device holding only some of them:
  device   its digits      alone
  0        0, 3, 6, 9        38%
  1        1, 4, 7           32%
  2        2, 5, 8           29%
  together, through Telix    91%
  Accuracy by round: 59%, 80%, 85%, 88%, 89%, 89%, 90%, 90%, 91%, 91%
  Each round, each device sent 5.1 KB of weights; no images left any device.
```

The model is a small softmax classifier in NumPy (650 numbers), so it trains in a second on any
machine, including an old Mac mini.

## Run it on your devices

You need a Telix node on each device (`telix node install`, paired as your devices) and
Python 3.10 or later. The first run sets up Flower in `~/.telix/fl/venv` (a few minutes).

On the device that coordinates (e.g. the home Mac mini):
```bash
telix fl start --devices 3
```
It starts Flower's SuperLink on `127.0.0.1:8000`, lets your devices (and only them) reach that
port through Telix, trains as device 0, and prints what to run on the others:
```bash
telix fl join "Mac mini" --part 1/3      # on the laptop
telix fl join "Mac mini" --part 2/3      # on the desktop
```
Each joining device adds a tunnel (its `127.0.0.1:18000` reaches the coordinator's port 8000)
and runs a Flower SuperNode through it. When the rounds are done, the coordinator prints the
table above and everything stops.

Options: `--rounds 10`, `--port 8000` (start and join), `--local-port 18000` (join),
`--python /path/to/python` (a Python that already has `flwr` and `scikit-learn`), `--verbose`
(all of Flower's output). `telix fl off` removes the tunnel settings `telix fl` added.

`--insecure` in Flower's own logs is expected: Flower's connections only go to localhost, and
Telix encrypts everything between devices end to end.

## By hand (any Flower app)

`telix fl` only automates this. On the coordinator, share the port with your devices
(`"env": { "TELIX_EXPOSE": "8000" }` in `~/.telix/config.json`, then `telix node restart`) and run:
```bash
flower-superlink --insecure --host 127.0.0.1 --port 8000
```
On each other device, forward a local port to it (`"env": { "TELIX_FORWARD": "18000=Mac mini:8000" }`)
and run:
```bash
flower-supernode --insecure --superlink 127.0.0.1:18000 --node-config "partition-id=1 num-partitions=3"
```
Then, on the coordinator, add `[superlink.telix]` with `address = "127.0.0.1:8000"` and
`insecure = true` to `~/.flwr/config.toml`, and start the run:
```bash
flwr run flower telix --stream
```

## Changing the app

The app here is also built into the `telix` command. After editing it, run
`node flower/embed.mjs`; `node tests/flower.mjs` checks the copy is up to date and runs the whole
demo across three nodes on a local bridge.
