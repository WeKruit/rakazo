import { createRequire } from "node:module";

/** Install before this isolated API creates its pool; pool connections bind their query method. */
export function profileQueryCounter() {
  const { Client } = createRequire(new URL("../../../packages/db/package.json", import.meta.url))(
    "pg",
  );
  const original = Client.prototype.query;
  let measuring = false,
    statements = 0;
  Client.prototype.query = function (...args) {
    if (measuring) statements++;
    return original.apply(this, args);
  };
  return {
    async measure(read) {
      statements = 0;
      measuring = true;
      try {
        const result = await read();
        return { result, statements };
      } finally {
        measuring = false;
      }
    },
    restore() {
      Client.prototype.query = original;
    },
  };
}
