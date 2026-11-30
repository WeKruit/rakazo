/** Writes the shared instructions bundle to a directory: tsx src/bundle.ts <dir> */
import { writeBundle } from "./account.ts";

await writeBundle(process.argv[2] ?? "bundle");
console.log("bundle written to", process.argv[2] ?? "bundle");
