// Does an Error created inside a setImmediate callback keep the Immediate alive through its captured
// stack frames, and does reading .stack release it? Also: does one retained Immediate keep the whole
// batch (the _idleNext/_idlePrev chain) alive? Isolated from the app: Node only.
//   mkdir -p run && cd run && node --expose-gc ../immediate-error-experiment.mjs
// (writes a.heapsnapshot and b.heapsnapshot in the current folder and reads them with ../heap-counts.mjs)
import { writeHeapSnapshot } from "node:v8";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
const als = new AsyncLocalStorage();
const keep = [];
const N = 500;
// a batch: N immediates queued in one tick; each runs inside its own ALS store (like a request), and the
// 3rd one creates an Error 2 frames deep (like Next's cacheController.abort(new Error(...))) and keeps it.
function inner(i) { if (i === 2) keep.push(new Error("render completed")); }
function middle(i) { inner(i); }
for (let i = 0; i < N; i++) als.run({ request: i, big: new Array(2000).fill(i) }, () => setImmediate(() => middle(i)));
setTimeout(() => {
  globalThis.gc?.();
  const a = writeHeapSnapshot("a.heapsnapshot");
  void keep[0].stack; // materialize: V8 formats the frames to a string and drops the structured frames
  globalThis.gc?.();
  const b = writeHeapSnapshot("b.heapsnapshot");
  for (const f of [a, b]) {
    const out = execFileSync("node", ["--max-old-space-size=4096", "../heap-counts.mjs", f, "3"], { encoding: "utf8" });
    const imm = /object:Immediate=(\d+)/.exec(out)?.[1]; console.log(f, "Immediates:", imm);
  }
}, 300);
