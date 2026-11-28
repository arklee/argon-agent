import { bridge } from "../../backend/src/remote/bridge.ts";

bridge(process.argv.slice(2));
