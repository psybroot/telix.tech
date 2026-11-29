// On-device AI with Flower Intelligence (https://flower.ai/intelligence).
//
// Runs an open model (Llama 3.2 1B by default) inside this browser tab, using
// WebGPU where available. The library is loaded only when someone turns this
// on, and the model is downloaded once from Hugging Face, then cached.
// Flower's optional cloud handoff ("remote handoff") stays OFF: nothing you
// ask leaves this device unless you share this AI with your own devices.
//
//   const ai = localAI({ onProgress: (p) => show(p.percentage) });
//   await ai.prepare();                                    // download + load
//   await ai.chat([{ role: "user", content: "Hi" }], { onToken });
//
//   serveAI(telix, { backend: flowerBackend() });          // share with your devices

export const FLOWER_URL = "https://cdn.jsdelivr.net/npm/@flwr/flwr@0.2.5/dist/flowerintelligence.bundled.es.js";
export const DEFAULT_MODEL = "meta/llama3.2-1b/instruct-fp16";

let loading = null;

/** Load Flower Intelligence once, with cloud handoff disabled. */
export function loadFlower(url = globalThis.TELIX_FLOWER_URL ?? FLOWER_URL) {
  loading ??= import(/* @vite-ignore */ url).then((m) => {
    const fi = m.FlowerIntelligence.instance;
    fi.remoteHandoff = false;
    return fi;
  }).catch((err) => {
    loading = null;
    throw new Error(`Couldn't load Flower Intelligence (${err.message}).`);
  });
  return loading;
}

/** A backend for serveAI() (and localAI()) that runs the model in this tab. */
export function flowerBackend({ model = DEFAULT_MODEL, onProgress } = {}) {
  let ready = null;
  const backend = {
    name: "Flower Intelligence",
    model,
    async prepare() {
      ready ??= (async () => {
        const fi = await loadFlower();
        const r = await fi.fetchModel(model, (p) => onProgress?.(p));
        if (!r.ok) throw new Error(r.failure?.description || "Couldn't load the model.");
        return fi;
      })().catch((err) => { ready = null; throw err; });
      return ready;
    },
    async models() {
      return [model];
    },
    async *chat(_model, messages, signal) {
      const fi = await backend.prepare();
      const queue = [];
      let wake = null;
      let finished = false;
      let failure = null;
      const push = (v) => { queue.push(v); wake?.(); };
      fi.chat({
        model, messages, stream: true, signal,
        onStreamEvent: (e) => { if (e?.chunk) push(e.chunk); },
      }).then((r) => {
        if (!r.ok) failure = new Error(r.failure?.description || "The model failed.");
      }, (err) => { failure = err; }).finally(() => { finished = true; wake?.(); });
      for (;;) {
        if (queue.length) { yield queue.shift(); continue; }
        if (finished) break;
        await new Promise((r) => { wake = r; });
        wake = null;
      }
      if (failure) throw failure;
    },
  };
  return backend;
}

/** The same interface as telix.ai(device), for the model on this device. */
export function localAI(options = {}) {
  const backend = flowerBackend(options);
  return {
    backend,
    local: true,
    prepare: () => backend.prepare(),
    models: () => backend.models(),
    async chat(messages, { onToken, signal } = {}) {
      let text = "";
      for await (const piece of backend.chat(backend.model, messages, signal)) {
        if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
        text += piece;
        onToken?.(piece);
      }
      if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
      return text;
    },
  };
}
