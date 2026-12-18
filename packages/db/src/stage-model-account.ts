// Only the three operator-generated identities have a Stage model lease. Keep the
// same anchored account format for PostgreSQL batch selection and session admission.
// A lease can close before the worker runs, so eligibility cannot depend on its files.
export const stageModelAccountPattern =
  "^kruit-sim-(tab-qa-[0-9]{13}-[a-f0-9]{16}|leased-(memory|template-then-send)-[0-9]{13}-[a-z0-9]{1,4})@example[.]com$";

const account = new RegExp(stageModelAccountPattern);

export function isStageModelAccount(email: string) {
  return account.test(email.toLowerCase());
}
