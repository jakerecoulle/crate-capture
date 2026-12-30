// node.script entry for CrateCapture.amxd (v2). Max finds it next to the device ([node.script node_main.mjs]),
// so the device holds no absolute path; the brain loads relative to this file.
import { startInMax } from "./src/node/device.mjs";
startInMax();
