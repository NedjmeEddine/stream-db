import createStreamDbModule from './streamdb.js';
import { WorkerACore } from './worker_a_core.mjs';

let portB = null;

const core = new WorkerACore({
    createMemory: (desc) => new WebAssembly.Memory(desc),
    createModule: (opts) => createStreamDbModule(opts),
    postToMain: (msg, transfer = []) => self.postMessage(msg, transfer),
    postToWorkerB: (msg) => {
        if (portB) portB.postMessage(msg);
    },
});

self.onmessage = (e) => {
    const msg = e.data || {};
    if (msg.type === 'INIT') {
        core.configure({
            maxMemoryMB: msg.maxMemoryMB,
            maxResultBytes: msg.maxResultBytes,
        });
        portB = msg.port;
        portB.onmessage = (pe) => {
            core.handleWorkerBMessage(pe.data);
        };
        return;
    }
    core.handleMainMessage(msg);
};
