/** Writes the shared instructions bundle to a directory: tsx src/bundle.ts <dir> */
import { writeBundle, writePlugin } from "./account.ts";

const dir = process.argv[2] ?? "bundle";
await writeBundle(dir);
await writePlugin(`${dir}/plugin`);
console.log("bundle written to", process.argv[2] ?? "bundle");
