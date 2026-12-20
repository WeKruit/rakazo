import { roleCandidateProfilePath } from "./roleCandidates";
import { useLingui } from "@lingui/react/macro";
import type { RecruitingCandidateSubsetResult } from "@rakazo/contracts";

export function CandidateSubsetReport({
  result,
  groupId,
}: {
  result: RecruitingCandidateSubsetResult;
  groupId?: string;
}) {
  const { t } = useLingui();
  const { criterion, count, populationCount } = result;
  return (
    <section
      aria-label={criterion}
      data-testid="candidate-subset"
      data-role-id={result.roleId}
      data-role-revision-id={result.roleRevisionId}
      data-round={result.round}
      data-population-count={populationCount}
      data-count={count ?? undefined}
      data-complete={result.complete}
      className="w-fit max-w-full space-y-3 rounded-[20px] border border-border bg-card px-5 py-4 text-sm text-foreground"
    >
      <p data-testid="subset-criterion" className="font-medium" dir="auto">
        {criterion}
      </p>
      <p data-testid="subset-count" className="text-base font-semibold">
        {count === null
          ? t`Review incomplete`
          : t`${count} of ${populationCount} supported`}
      </p>
      {(["members", "otherReviewed"] as const).map((group) => (
        <div key={group} data-group={group}>
          <p className="font-medium">
            {group === "members"
              ? t`Supported`
              : t`Reviewed without supporting evidence`}
          </p>
          {result[group].length ? (
            <ul className="mt-1 list-inside list-disc text-muted-foreground">
              {result[group].map((person) => (
                <li
                  key={person.candidateKey}
                  data-candidate-key={person.candidateKey}
                  dir="auto"
                >
                  {groupId ? (
                    <a
                      className="underline"
                      href={roleCandidateProfilePath(
                        groupId,
                        person.candidateKey,
                      )}
                    >
                      {person.name ?? t`Unnamed candidate`}
                    </a>
                  ) : (
                    (person.name ?? t`Unnamed candidate`)
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{t`None`}</p>
          )}
        </div>
      ))}
      <p
        data-group="unresolvedKeys"
        data-candidate-keys={JSON.stringify(result.unresolvedKeys)}
        className="text-muted-foreground"
      >
        {t`Unresolved`} · {result.unresolvedKeys.length}
      </p>
      {groupId && (
        <a
          className="inline-block underline"
          href={`/app/g/${encodeURIComponent(groupId)}?view=results`}
        >
          {t`Open role results`}
        </a>
      )}
    </section>
  );
}
