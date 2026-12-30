// Entry for --surface mode: the CrateCapture control surface (surface/CrateCapture) starts
//   <Live's bundled node> surface_main.mjs --surface <port>
// `make surface` copies this file and src/node/ into surface/CrateCapture/engine/.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  process.stderr.write(`crate-capture: Node ${process.versions.node} is too old (needs 22.12+)\n`);
  process.exit(3);
}
const { startSurface } = await import("./src/node/surface.mjs");
startSurface().catch((e) => { process.stderr.write(`crate-capture: ${e?.stack ?? e}\n`); process.exit(2); });
