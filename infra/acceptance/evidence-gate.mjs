/**
 * Four outcomes for a check. A required gap, an HTTP 500, a missing account, or a short sample
 * does not pass. An optional gap passes only with an explicit N/A reason.
 */

export function foreignReadAfterSelf({ selfStatus, selfEmpty, foreignStatus = 0, naReason }) {
  if (selfStatus === 0)
    return { status: "env_error", exitCode: 2, detail: "self read did not connect" };
  if (selfStatus >= 500)
    return { status: "product_fail", exitCode: 1, detail: `self read HTTP ${selfStatus}` };
  if (selfStatus !== 200 || selfEmpty) {
    if (naReason) return { status: "uncovered", exitCode: 0, detail: naReason, naReason };
    return { status: "uncovered", exitCode: 1, detail: "missing positive self-read" };
  }
  if (foreignStatus === 0)
    return { status: "env_error", exitCode: 2, detail: "foreign read did not connect" };
  if (foreignStatus >= 500)
    return { status: "product_fail", exitCode: 1, detail: `foreign read HTTP ${foreignStatus}` };
  return { status: "pass", exitCode: 0, detail: "self read succeeded before the foreign read" };
}

export function sampleCoverage(ran, required) {
  if (!Number.isInteger(required) || required < 1)
    return { status: "uncovered", exitCode: 1, detail: "required sample count missing" };
  if (!Number.isInteger(ran) || ran < required)
    return { status: "uncovered", exitCode: 1, detail: `${ran}/${required}` };
  return { status: "pass", exitCode: 0, detail: `${ran}/${required}` };
}

/** Keep the first failure wherever it occurs. A retry is a new trial. */
export function keepFirstFailure(attempts) {
  if (!attempts.length) return { status: "uncovered", exitCode: 1, detail: "no attempt" };
  const index = attempts.findIndex((attempt) => attempt.status !== "pass");
  if (index < 0) return attempts[0];
  return { ...attempts[index], kept: "first", later: attempts.slice(index + 1) };
}

export function isolationGate(report) {
  if (report.missingAccount)
    return { status: "env_error", exitCode: 2, detail: report.missingAccount };
  const uncovered = (report.unexercised ?? []).filter((item) => !item.naReason && item.exitCode !== 0);
  const product = (report.checks ?? []).filter(
    (check) => check.status === "product_fail" || check.verdict === "leak",
  );
  const env = (report.checks ?? []).filter((check) => check.status === "env_error");
  const short = (report.samples ?? []).filter((sample) => sampleCoverage(sample.ran, sample.required).exitCode);
  if (product.length || short.length)
    return {
      status: "product_fail",
      exitCode: 1,
      detail: short[0] ? sampleCoverage(short[0].ran, short[0].required).detail : product[0]?.detail,
    };
  if (uncovered.length)
    return { status: "uncovered", exitCode: 1, detail: uncovered[0].detail ?? uncovered[0].name };
  if (env.length) return { status: "env_error", exitCode: 2, detail: env[0].detail };
  return { status: "pass", exitCode: 0 };
}
