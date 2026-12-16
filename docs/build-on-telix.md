# Build on Telix

Telix gives your app your users' own devices and contacts on one private network: pairing by QR
code or link, presence, encrypted messages, file transfers and AI running on their own computers.
There are no accounts and no app servers to run. Telix Drop, at [telix.tech](https://telix.tech),
is the first app built this way.

The SDK is plain JavaScript modules in [`client/`](../client). It runs in modern browsers and in
Node.js 22+.

## Get the SDK

Install it from this repo:

```bash
npm install github:psybroot/telix.tech
```

```js
import { Telix } from "telix/client/sdk.js";
```

Or copy the `client/` folder into your project and import `./client/sdk.js`. In the browser, serve
the files as ES modules (`<script type="module">`).

## Start a device

```js
import { Telix, parseInvite } from "telix/client/sdk.js";

const telix = await Telix.start({
  url: "https://telix.tech",   // the bridge; defaults to the page's own origin
  owner: "Ada",                // the user's name, shown to their contacts
  device: "Ada's laptop",      // this device's name
});

console.log(telix.me);         // { id, name, owner, webId }
```

`Telix.start` creates the device's key pair the first time and stores it, so the device keeps the
same ID. In the browser it uses IndexedDB. In Node.js, or to choose where it goes, pass
`store: { get(key), set(key, value) }` (both may return promises). `memoryStore()` is a throwaway
store for tests.

Two more options help a UI feel fast: `onLoad(telix)` runs as soon as saved devices and contacts are
loaded, before the network is up, and `onProgress({ stage, linked, want })` reports start-up stages.

## Pair devices and contacts

A user's own devices form their **web**. Contacts are other people's webs. Both are added the same
way: one device makes an invite, the other opens it.

```js
// On the device that invites: show this as a QR code or a link.
const { url } = telix.createInvite("device");   // or "contact"

// On the device that joins:
const invite = parseInvite(urlFromQrCode);
const { kind, name } = await telix.acceptInvite(invite);
```

An invite works once, for 15 minutes, and the inviting device has to stay online until it's used
(`cancelInvite(token)` withdraws one early).
Its secret is in the URL's `#fragment`, which browsers never send to servers. When pairing
completes, both sides get a `paired` event.

### Nearby: pair with a tap on the same network

Devices that reach the bridge from the same public address (one home or office network) and turn Nearby on see each other, so pairing needs no link or QR code:

```js
telix.setNearby(true, { kind: "Firefox on Mac" });         // show this device here; false hides it
telix.addEventListener("nearby", () => render(telix.nearby())); // [{ id, name, kind, paired }]

const { code, cancel } = await telix.pairNearby(id);         // show `code`
telix.addEventListener("nearby-request", ({ detail }) => {   // on the other device
  // detail: { from, name, code, accept(), decline() }. Ask the person to check
  // that both screens show the same code, then call accept().
});
```

Nearby depends on devices reaching the bridge from the same address, which iCloud Private Relay, VPNs and mobile data break. Pairing by code works everywhere:

```js
const { code } = await telix.openPairCode();                 // show "482 913" (10 minutes, one use)
telix.addEventListener("pair-code-request", ({ detail }) => { // { from, name, kind, allow(), deny() }
  if (confirm(`${detail.name} wants to join your devices`)) detail.allow(); else detail.deny();
});
await telix.joinWithCode("482913", { kind: "Safari on iPhone" }); // on the new device
```

The bridge keeps the code for 10 minutes, deletes it once used, and limits wrong tries. The device that showed it allows the new one, then sends the same one-time invite as Nearby.

The offer is a one-time invite that only the tapped device can use, sent through the bridge only between two visible devices on the same network. The 4-digit code comes from the invite's secret and both device IDs, so if anyone swapped the invite on the way, the codes would differ. The bridge groups devices by a hash of their address (salted daily) and never stores it. Nearby pairs your own devices; add contacts with an invite as before.

## Devices, contacts and presence

```js
telix.devices();        // [{ id, name, caps?, me, online }...], this device first
telix.contacts();        // [{ webId, name, online, devices: [...] }...]
telix.isOnline(id);     // true or false
telix.nameOf(id);       // a display name for any device you know

telix.addEventListener("change", () => render(telix.devices(), telix.contacts()));
```

Device lists stay in sync across all of a user's devices, and contacts' device lists update
automatically. `forgetDevice(id)` and `removeContact(webId)` undo a pairing.

Contacts were called **friends** before December 2026. The SDK still reads the old names from
devices on older code (invite links, saved lists, pairing messages), and a node's `aiFriends`
setting or `TELIX_AI_FRIENDS` still works, so nothing needs re-pairing.

## Send messages

```js
telix.send(deviceId, { hello: "from my phone" });   // any JSON-safe value

telix.addEventListener("message", (e) => {
  const { from, name, data } = e.detail;
});
```

Messages only go to the user's own devices and their contacts' devices. Anything from a stranger is
dropped.

## Send files

```js
telix.sendFile(deviceId, file);     // to one of your devices
telix.sendFile(contactWebId, file);  // to a contact: whichever of their devices accepts first

telix.addEventListener("offer", (e) => {
  // A contact wants to send a file. Your own devices skip this and accept automatically.
  const { xid, name, size } = e.detail;
  askUser() ? telix.transfers.accept(xid) : telix.transfers.decline(xid);
});
telix.addEventListener("transfer", (e) => showProgress(e.detail));
telix.addEventListener("file", (e) => save(e.detail.blob, e.detail.name));
```

Files travel in encrypted 24 KB chunks, with acknowledgements and resends. A "no" on any of the
recipient's devices declines everywhere.

## Shared clipboard

```js
telix.sendText(deviceOrContactId, "copied text");   // up to 64K characters
telix.addEventListener("text", (e) => show(e.detail.text));
```

## AI on the user's own devices

A computer running [Ollama](https://ollama.com) and a Telix node (see [Run a node](run-a-node.md))
offers its models to the user's other devices. Questions and answers go device to device, encrypted
end to end, and no cloud AI provider sees them.

```js
const home = telix.devices().find((d) => d.caps?.includes("ai"));
const models = await telix.ai(home.id).models();
const answer = await telix.ai(home.id).chat(
  [{ role: "user", content: "Summarise my notes" }],
  { onToken: (t) => output.append(t) },
);
```

`client/ai-local.js` runs a small model in the browser itself, with
[Flower Intelligence](https://flower.ai/intelligence) and WebGPU.

## Your own message types

Register a handler for your own operations, and use `send` for anything simple:

```js
telix.onOp("myapp-sync", (from, data, relation) => { /* relation.kind is "device" or "contact" */ });
```

## Lower level: the mesh

`client/telix.js` exports `Mesh`, which the SDK is built on: peer IDs, routing and WebRTC links
without the idea of devices or contacts. `client/tunnel.js` (Node.js) carries TCP ports between
devices, which is how [Flower federated learning](../flower/README.md) runs across a user's devices
(`telix fl start` and `telix fl join` set it up).

## How the mesh keeps data private

- A device's ID is the hash of its public signing key, and the bridge checks that each device owns
  its key.
- Each session's encryption key is signed into a "card". App data is encrypted with AES-256-GCM for
  the recipient, with sender and recipient bound in, so devices relaying it can't read, change,
  re-address, forge or replay it.
- Connection offers routed through the mesh are signed, so a relay can't put itself in the middle.
- The bridge only makes introductions. After that, data goes device to device.

What isn't hidden yet: relays can see who talks to whom, how much and when.

## Good to know

- **Use your own copy of the SDK.** telix.tech serves `client/` for its own pages, but that copy
  isn't available while the site is in test mode, and it changes without notice.
- **Networks:** `Telix.start({ network })` defaults to `"main"`. Anyone who knows a network's name
  can join it, so use a hard-to-guess name for a private test network.
- **Clocks:** devices reject messages signed more than 5 minutes out of step, so keep device clocks
  synced.
- **One connection per identity.** A device's key is its identity, and the bridge keeps one
  connection per identity: when a second copy connects, the first is dropped. In a browser every
  tab of the same site shares one key, so two tabs running Telix are two copies. When the bridge
  drops yours for that reason, the mesh stops reconnecting and fires a `replaced` event:

  ```js
  telix.mesh.addEventListener("replaced", () => showNotice("Telix is open in another tab."));
  ```

  Better still, let only one tab run Telix, for example with a
  [Web Lock](https://developer.mozilla.org/docs/Web/API/Web_Locks_API) held for the page's life,
  as telix.tech does. Native nodes log the reason and exit.
