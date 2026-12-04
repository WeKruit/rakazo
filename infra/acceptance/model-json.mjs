/** A model's JSON answer. A malformed or empty reply (a stray quote, an empty error from the CLI)
 * is the test's own hiccup, not Kruit's, so it is asked again, up to three times. */
export async function readModelJson(
  read,
  validate = () => null,
  pause = (ms) => new Promise((r) => setTimeout(r, ms)),
) {
  let last;
  let feedback;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await pause(attempt * 5_000);
    try {
      const raw = await read(feedback);
      feedback = "Response did not contain a complete JSON object";
      const result = parse(raw);
      const problem = validate(result);
      if (problem) {
        feedback = problem;
        throw new Error(problem);
      }
      return result;
    } catch (error) {
      last = error;
    }
  }
  throw last;
}
/** The first JSON object in a model's reply. */
function parse(text) {
  const start = text.indexOf("{");
  for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
    const candidate = text.slice(start, end + 1);
    try {
      return JSON.parse(candidate);
    } catch {}
    // A model sometimes writes a multi-line email inside a JSON string without escaping its lines.
    try {
      return JSON.parse(candidate.replace(/\r?\n/g, "\\n"));
    } catch {}
  }
  throw new Error("response did not contain a complete JSON object");
}
