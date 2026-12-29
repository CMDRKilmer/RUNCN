import { computed, reactive, ref, shallowReactive, shallowRef, toRaw } from 'vue';

// Vite's unimport plugin transforms main-bundle modules, not the inline worker
// sub-bundle. Expose the Vue helpers and a safe empty `config` stub on
// globalThis before transitive store imports initialize inside the Web Worker.
const workerGlobal = globalThis as Record<string, unknown>;
workerGlobal.ref ??= ref;
workerGlobal.computed ??= computed;
workerGlobal.reactive ??= reactive;
workerGlobal.shallowRef ??= shallowRef;
workerGlobal.shallowReactive ??= shallowReactive;
workerGlobal.toRaw ??= toRaw;
workerGlobal.config ??= { url: {} };
