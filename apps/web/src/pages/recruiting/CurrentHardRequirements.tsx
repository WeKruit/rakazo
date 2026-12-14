import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { RecruitingCandidateQualification } from "@rakazo/contracts";

/** Results and historical result views display the qualification supplied for this role today. */
export function CurrentHardRequirements({
  qualification,
  withHeading = false,
  clamp = false,
}: {
  qualification?: RecruitingCandidateQualification;
  withHeading?: boolean;
  /** A table row shows two lines; the full explanation stays in the title and the profile. */
  clamp?: boolean;
}) {
  const { t } = useLingui();
  const reason = qualification?.reason;
  const explanation =
    reason === "Awaiting sourced evidence for the current requirements."
      ? t`Awaiting sourced evidence for the current requirements.`
      : reason === "The saved findings do not cover the current requirements."
        ? t`The saved findings do not cover the current requirements.`
        : reason === "Ruled out by the recruiter."
          ? t`Ruled out by the recruiter.`
          : reason;
  return (
    <div className="space-y-0.5 break-words text-xs">
      {withHeading ? (
        <p className="text-muted-foreground">
          <Trans>Current hard requirements</Trans>
        </p>
      ) : null}
      <p className="font-medium">
        {qualification?.state === "verified" && qualification.unconfirmed
          ? t`Qualifies by the search grade`
          : qualification?.state === "verified"
            ? t`Meets requirements`
            : qualification?.state === "ineligible"
              ? t`Ineligible`
              : t`More evidence needed`}
      </p>
      {qualification?.state === "verified" && qualification.unconfirmed ? (
        // Counted by the search's grade: confirmation is still open (PM fieldbook 12-14, T121).
        <p className="text-muted-foreground">
          <Plural
            value={qualification.unconfirmed}
            one="# requirement not yet confirmed"
            other="# requirements not yet confirmed"
          />
        </p>
      ) : null}
      {qualification?.state !== "verified" ? (
        <p
          className={clamp ? "line-clamp-2 text-muted-foreground" : "text-muted-foreground"}
          title={clamp ? explanation : undefined}
        >
          {explanation ?? t`Evidence for the current requirements is unavailable.`}
        </p>
      ) : null}
    </div>
  );
}
