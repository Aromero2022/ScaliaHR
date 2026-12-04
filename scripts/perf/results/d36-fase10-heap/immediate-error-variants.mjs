// When does an Error created in a setImmediate callback retain the Immediate (through V8's captured
// frame receiver)? Variants: callback arrow vs plain function; Error at depth 1 vs 3; single vs batch.
//   node --expose-gc immediate-error-variants.mjs > immediate-error-variants.txt
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function gcTwice() { await sleep(20); globalThis.gc(); await sleep(50); globalThis.gc(); await sleep(50); }
async function variant(name, { plain, depth, batch }) {
  let finalized = 0; const reg = new FinalizationRegistry(() => finalized++);
  const held = [];
  const make = () => { if (depth === 3) { const inner = () => held.push(new Error("r")); const mid = () => inner(); mid(); } else held.push(new Error("r")); };
  const cb = plain ? function () { make(); } : () => { make(); };
  await new Promise((resolve) => {
    for (let i = 0; i < batch; i++) { let imm = setImmediate(i === 0 ? cb : () => {}); reg.register(imm, i); imm = null; }
    setImmediate(resolve);
  });
  await gcTwice();
  const unreadAlive = batch - finalized;
  for (const e of held) void e.stack;
  await gcTwice();
  const readAlive = batch - finalized;
  console.log(`${name.padEnd(28)} stack unread: ${unreadAlive}/${batch} alive   after .stack: ${readAlive}/${batch} alive`);
}
await variant("arrow, depth1, single", { plain: false, depth: 1, batch: 1 });
await variant("function, depth1, single", { plain: true, depth: 1, batch: 1 });
await variant("arrow, depth3, single", { plain: false, depth: 3, batch: 1 });
await variant("function, depth3, single", { plain: true, depth: 3, batch: 1 });
await variant("arrow, depth1, batch200", { plain: false, depth: 1, batch: 200 });
await variant("function, depth1, batch200", { plain: true, depth: 1, batch: 200 });
await variant("arrow, depth3, batch200", { plain: false, depth: 3, batch: 200 });
await variant("function, depth3, batch200", { plain: true, depth: 3, batch: 200 });
