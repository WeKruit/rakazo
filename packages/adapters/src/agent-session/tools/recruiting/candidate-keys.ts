import { recruitingLinkedinPersonKey } from "@rakazo/core";

/** An exact profile URL and its stored key identify the same profile. */
export function savedCandidateKeyForm(key: string): string {
  return recruitingLinkedinPersonKey(key) ?? key;
}
