import { WorkerBRuntime } from './worker_b_runtime.mjs';

const runtime = new WorkerBRuntime({
    postToMain: (msg) => self.postMessage(msg),
});

self.onmessage = (e) => runtime.handleMainMessage(e.data);
