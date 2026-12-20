import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { useRef } from "react";

/**
 * A chat before its first message: what to send, and one example to start from. In a new role's
 * own chat the recruiter can also start from a job description file or a job link.
 */
export function KruitWelcome({
  onExample,
  onFiles,
}: {
  onExample: (text: string) => void;
  /** Set in a new role's chat: the job description file goes to the composer like any attachment. */
  onFiles?: (files: FileList) => void;
}) {
  const { t } = useLingui();
  const fileInput = useRef<HTMLInputElement>(null);
  const example = t`Client: a Series B fintech in New York. Role: Senior Backend Engineer, 6+ years, Go or Java, payments experience, onsite 3 days a week, base $200–240k.`;
  return (
    <div data-testid="kruit-welcome" className="grid flex-1 place-items-center px-6">
      <div className="max-w-[440px] text-center">
        <h2 className="text-xl font-medium tracking-tight">
          {onFiles ? (
            <Trans>Start with the job description</Trans>
          ) : (
            <Trans>Paste a job description to start</Trans>
          )}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {onFiles ? (
            <Trans>
              Paste it here, upload the PDF or Word file, or send a job post link. Kruit sets up the
              role and finds ten people for you to review.
            </Trans>
          ) : (
            <Trans>
              Kruit finds ten people for you to review, then refines from your feedback.
            </Trans>
          )}
        </p>
        <div className="mt-5 flex justify-center gap-2">
          {onFiles ? (
            <>
              <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                <Trans>Upload a file</Trans>
              </Button>
              <input
                ref={fileInput}
                type="file"
                hidden
                accept=".pdf,.doc,.docx,.txt,.md,image/*"
                onChange={(event) => {
                  if (event.target.files?.length) onFiles(event.target.files);
                  event.target.value = "";
                }}
              />
            </>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => onExample(example)}>
            <Trans>Use an example</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}
