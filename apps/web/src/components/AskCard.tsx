import { t } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web-lazy";
import type {
  AskAnswer,
  AskConnection,
  AskFormContent,
  AskFormResponse,
  ConnectionAskAnswer,
  ThreadMessage,
} from "@rakazo/contracts";
import { commandVariableName, parseAskFormResponse } from "@rakazo/contracts";
import {
  askFormContent,
  askFormDefaults,
  askFormOptions,
  connectCardOpen,
  isApprovalAskBlock,
  isSecretAskBlock,
  multiSelectAskAnswer,
  selectedAskActionLabel,
} from "@rakazo/core";
import { Button, Checkbox, Input, Textarea } from "@rakazo/ui-web";
import { PencilLine, Plug } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useStoredDraft, writeCardDraft } from "../lib/composer-draft";
import { connectMcpOauth } from "../lib/mcp-connect";
import { errorText } from "../lib/user-error";
import { useDraftSuggestion } from "./DraftSuggestion";
import { SuccessPop } from "./ai/primitives";
import { EmailPreview } from "./EmailPreview";
import { InactiveAsk } from "./InactiveAsk";
import { MailReplyAskContent } from "./MailReplyAskContent";

export type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;

/** What the recruiter has started on an open card, kept across reloads. */
type CardDraft = { answer: string; picked: string[]; form: AskFormContent };

/** A, B, C… beside a card's choices: a list to scan, ending in the recruiter's own answer. */
function choiceLetter(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

function ChoiceLetter({ index }: { index: number }) {
  return (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border text-sm text-muted-foreground"
    >
      {choiceLetter(index)}
    </span>
  );
}

/**
 * A choice's name, with what picking it means beneath when the question gave one. The
 * description is the control's description (aria-describedby), never part of its name.
 */
function ChoiceText({ action, descriptionId }: { action: { label: string; description?: string }; descriptionId: string }) {
  if (!action.description) return <>{action.label}</>;
  return (
    <span className="flex min-w-0 flex-col">
      <span>{action.label}</span>
      <span id={descriptionId} className="text-sm text-muted-foreground">
        {action.description}
      </span>
    </span>
  );
}

function formatAnsweredState(
  answer: string | undefined,
  approval: boolean,
  secret: boolean,
  outcome?: "created" | "cancelled" | "send_approved",
  actions?: AskBlock["actions"],
): string {
  if (secret) return t`Saved`;
  if (outcome === "send_approved") return t`Approved`;
  if (!answer) return t`Answered`;
  if (!approval) return t`Answered: ${selectedAskActionLabel(answer, actions)}`;
  const label = actions?.find((action) => action.id === answer)?.label;
  if (answer === "allow" && (label === "Create address" || label === "Use this address"))
    return t`Address confirmed`;
  if (answer === "deny" && label === "Change the address") return t`Address change requested`;
  if (outcome === "created") return t`Created`;
  if (outcome === "cancelled") return t`Cancelled`;
  if (answer === "allow" && (label === undefined || label === "Allow once")) return t`Allowed once`;
  if (
    answer === "always" &&
    (label === undefined || label === "Always allow this tool" || label === "Always allow")
  )
    return t`Always allowed`;
  if (answer === "always" && label === "Send, and don't ask again for this role")
    return t`Sent; this role won't ask again`;
  if (answer === "deny" && (label === undefined || label === "Deny")) return t`Denied`;
  return t`Answered: ${label === undefined ? selectedAskActionLabel(answer, actions) : approvalActionLabel(answer, label)}`;
}

function approvalActionLabel(
  id: string,
  fallback: string,
  outcome?: "created" | "cancelled" | "send_approved",
): string {
  if (id === "allow" && fallback === "Create address") return t`Create address`;
  if (id === "allow" && fallback === "Use this address") return t`Use this address`;
  if (id === "deny" && fallback === "Change the address") return t`Change the address`;
  if (id === "allow" && fallback === "Open role")
    return t({ message: "Open role", context: "opens a new role" });
  if (id === "deny" && fallback === "Not now") return t`Not now`;
  if (id === "allow" && fallback === "Cancel interview") return t`Cancel interview`;
  if (id === "deny" && fallback === "Keep interview") return t`Keep interview`;
  if (outcome === "created") return t`Create space`;
  if (outcome === "cancelled") return t`Cancel`;
  if (id === "allow" && fallback === "Allow once") return t`Allow once`;
  if (id === "always" && (fallback === "Always allow this tool" || fallback === "Always allow"))
    return t`Always allow this tool`;
  if (id === "always" && fallback === "Send, and don't ask again for this role")
    return t`Send, and don't ask again for this role`;
  if (id === "deny" && fallback === "Deny") return t`Deny`;
  if (id === "allow" && fallback === "Confirm and send") return t`Confirm and send`;
  if (id === "allow" && fallback === "Send invitation") return t`Send invitation`;
  if (id === "allow" && fallback === "Confirm calendar change") return t`Confirm calendar change`;
  if (id === "deny" && fallback === "Cancel") return t`Cancel`;
  if (id === "allow" && fallback === "Looks good, start searching")
    return t`Looks good, start searching`;
  if (id === "deny" && fallback === "Needs changes") return t`Needs changes`;
  return fallback;
}

/** Translates recruiting approval titles; the exact target after "→" stays as sent. */
function approvalTitle(text: string): string {
  const [action, ...rest] = text.split(" → ");
  const target = rest.length ? ` → ${rest.join(" → ")}` : "";
  const titles: Record<string, string> = {
    "Confirm sending the first email": t`Confirm sending the first email`,
    "Confirm reply": t`Confirm reply`,
    "Sent without asking, as you chose for this role": t`Sent without asking, as you chose for this role`,
    "Create this sending address?": t`Create this sending address?`,
    "Use this sending address?": t`Use this sending address?`,
    "Confirm requirements": t`Confirm requirements`,
    "Role requirements": t`Role requirements`,
    "Approve documents": t`Approve documents`,
    "Approve calibration": t`Approve calibration`,
    "Confirm sending email": t`Confirm sending email`,
    "Confirm forwarding email": t`Confirm forwarding email`,
    "Confirm emailing these candidates": t`Confirm emailing these candidates`,
    "Confirm interview booking": t`Confirm interview booking`,
    "Confirm interview change": t`Confirm interview change`,
    "Confirm interview cancellation": t`Confirm interview cancellation`,
  };
  const title = action === undefined ? undefined : titles[action];
  return title ? title + target : text;
}

function secretFieldLabel(purpose: AskBlock["purpose"]): string {
  if (purpose === "password") return t`Password`;
  if (purpose === "api_key") return t`API key`;
  return t`Code`;
}

export function AskCard({
  block,
  postedAt,
  canAnswer,
  onAnswer,
  panel,
  suggestion,
  draftKey,
}: {
  block: AskBlock;
  /** This card's own key (its message and block): what the recruiter started on it survives a reload. */
  draftKey?: string;
  /** When the card was posted: tells repeated approvals apart in the recruiter's own terms. */
  postedAt?: string;
  canAnswer: boolean;
  onAnswer: (text: AskAnswer, username?: string) => Promise<void>;
  /** Inputs the question needs beyond its choices (such as votes on people); they answer the card. */
  panel?: ReactNode;
  /** An editable preview for the empty answer box. */
  suggestion?: string;
}) {
  if (block.connection) {
    return (
      <ConnectionAskCard
        connection={block.connection}
        answer={block.status === "answered" ? block.answer : undefined}
        canAnswer={canAnswer && connectCardOpen(block)}
        onAnswer={onAnswer}
      />
    );
  }
  return (
    <QuestionAskCard
      block={block}
      postedAt={postedAt}
      canAnswer={canAnswer}
      onAnswer={onAnswer}
      panel={canAnswer && block.status !== "answered" ? panel : undefined}
      suggestion={suggestion}
      draftKey={draftKey}
    />
  );
}

type ConnectionState = "idle" | "connecting" | "connected" | "failed";

/** Asks the user to connect an integration through the existing MCP OAuth flow, then answers
 * the same ask so the waiting run continues. Signing in never expires, so it has no deadline. */
function ConnectionAskCard({
  connection,
  answer,
  canAnswer,
  onAnswer,
}: {
  connection: AskConnection;
  answer: string | undefined;
  canAnswer: boolean;
  onAnswer: (text: AskAnswer) => Promise<void>;
}) {
  const { t } = useLingui();
  const [state, setState] = useState<ConnectionState>("idle");
  const [declining, setDeclining] = useState(false);
  const busy = state === "connecting" || declining;
  const { name } = connection;

  async function connect() {
    if (busy) return;
    setState("connecting");
    try {
      const result = await connectMcpOauth(connection.serverId);
      if (result === "cancelled") {
        setState("failed");
        return;
      }
      setState("connected");
      // A card closed earlier records the sign-in only when no other work is running; the
      // connection itself is made either way.
      await onAnswer("connected" satisfies ConnectionAskAnswer).catch((error: unknown) => {
        if (answer === undefined) throw error;
      });
    } catch {
      setState("failed");
    }
  }

  async function decline() {
    if (busy) return;
    setDeclining(true);
    try {
      await onAnswer("not_connected" satisfies ConnectionAskAnswer);
    } catch {
      setState("failed");
    } finally {
      setDeclining(false);
    }
  }

  const connected = answer === "connected" || state === "connected";
  return (
    <fieldset
      data-testid="connection-ask-card"
      aria-label={t`Connect ${name}`}
      className="min-w-0 w-full max-w-md rounded-2xl border border-border bg-card px-4 py-3.5"
    >
      <div className="flex items-center gap-3">
        {connection.iconUrl ? (
          <img
            src={connection.iconUrl}
            alt=""
            className="h-10 w-10 shrink-0 rounded-[10px] bg-muted object-contain p-1"
          />
        ) : (
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-muted text-foreground">
            <Plug size={18} strokeWidth={1.8} aria-hidden />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium text-foreground">
            <Trans>Connect {name}</Trans>
          </span>
          <span className="block text-[13px] text-muted-foreground">{connection.reason}</span>
        </span>
      </div>
      {connection.drafts?.map((draft, index) => (
        <article key={index} className="mt-3 min-w-0 border-t border-border pt-3 text-sm">
          <p className="break-words">{draft.to.join(", ")}</p>
          <p className="mt-1 break-words font-medium">{draft.subject}</p>
          <p className="mt-2 whitespace-pre-wrap break-words">{draft.body}</p>
        </article>
      ))}
      {connected ? (
        <div className="mt-3">
          <SuccessPop label={t`Connected`} />
        </div>
      ) : answer !== undefined && !canAnswer ? (
        <div className="mt-3 text-[13px] text-muted-foreground">
          <Trans>Not now</Trans>
        </div>
      ) : !canAnswer ? (
        <div className="mt-3 text-[13.5px] font-medium text-muted-foreground">
          <InactiveAsk />
        </div>
      ) : (
        <>
          {state === "failed" ? (
            <p className="mt-3 text-[13px] text-destructive">
              <Trans>Could not connect. Try again.</Trans>
            </p>
          ) : null}
          <div className="mt-3 flex gap-2">
            <Button className="rounded-full" disabled={busy} onClick={() => connect()}>
              {state === "connecting" ? <Trans>Connecting…</Trans> : <Trans>Connect</Trans>}
            </Button>
            {answer === undefined ? (
              <Button
                variant="ghost"
                className="rounded-full text-muted-foreground"
                disabled={busy}
                onClick={() => decline()}
              >
                <Trans>Not now</Trans>
              </Button>
            ) : null}
          </div>
        </>
      )}
    </fieldset>
  );
}

function QuestionAskCard({
  block,
  postedAt,
  canAnswer,
  onAnswer,
  panel,
  suggestion,
  draftKey,
}: {
  block: AskBlock;
  /** When the card was posted: tells repeated approvals apart in the recruiter's own terms. */
  postedAt?: string;
  canAnswer: boolean;
  onAnswer: (text: AskAnswer, username?: string) => Promise<void>;
  panel?: ReactNode;
  suggestion?: string;
  draftKey?: string;
}) {
  const { t, i18n } = useLingui();
  const posted = postedAt
    ? new Intl.DateTimeFormat(i18n?.locale ?? "en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(postedAt))
    : undefined;
  const secretInput = isSecretAskBlock(block);
  // A secret is never written down; every other started answer is kept per card.
  const keepKey = !secretInput && block.status !== "answered" ? draftKey : undefined;
  const empty = useMemo<CardDraft>(
    () => ({
      answer: "",
      picked: [],
      form: block.requestedSchema ? askFormDefaults(block.requestedSchema) : {},
    }),
    [block.requestedSchema],
  );
  // One stored answer per card: every place that shows this card shows the same started answer.
  const [draft, setDraft] = useStoredDraft<CardDraft>(keepKey, empty);
  const latest = useRef(draft);
  latest.current = draft;
  const update = (change: Partial<CardDraft>) => {
    const next = { ...latest.current, ...change };
    latest.current = next;
    setDraft(
      next.answer || next.picked.length || JSON.stringify(next.form) !== JSON.stringify(empty.form)
        ? next
        : undefined,
    );
  };
  const { answer, picked, form: formValues } = draft;
  const setAnswer = (value: string) => update({ answer: value });
  const setPicked = (value: string[] | ((current: string[]) => string[])) =>
    update({ picked: typeof value === "function" ? value(latest.current.picked) : value });
  const setFormValues = (value: AskFormContent | ((current: AskFormContent) => AskFormContent)) =>
    update({ form: typeof value === "function" ? value(latest.current.form) : value });
  const [username, setUsername] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (draftKey && !keepKey) writeCardDraft(draftKey, undefined);
  }, [draftKey, keepKey]);
  const formId = useId();
  const title = block.approvalEffectId ? approvalTitle(block.text) : block.text;
  const drafts = block.mailReply ? [block.mailReply] : block.reviewedEmails;
  const context = drafts
    ?.map(({ to, subject }) => [to.join(", "), subject].filter(Boolean).join(" · "))
    .join(" / ");
  const reviewTitle = context ? `${title} · ${context}` : title;
  const quoted = block.approvalEffectId
    ? (block.reviewedEmails ?? []).flatMap((email) =>
        email.body?.trim() ? [{ ...email, body: email.body }] : [],
      )
    : [];
  const unquoted = quoted.length ? (block.reviewedEmails?.length ?? 0) - quoted.length : 0;
  const submitting = pendingAction !== null;
  // A reply card stored before replies stopped taking a standing choice (2026-12-18) sends once.
  const offered =
    block.standingSend === "reply"
      ? block.actions?.filter((action) => action.id !== "always")
      : block.actions;
  const approvalActions = isApprovalAskBlock(block) ? offered : undefined;
  const askActions = offered;
  const choiceIdBase = useId();
  const multiple = Boolean(
    block.multiple && askActions?.length && !approvalActions && !secretInput,
  );
  // Picked labels in the card's own option order, then anything typed.
  const typedAnswer = multiple
    ? multiSelectAskAnswer(
        (askActions ?? []).filter((action) => picked.includes(action.id)).map((a) => a.label),
        answer,
      )
    : answer;
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const hint = useDraftSuggestion(
    !answer && !submitting && !multiple && !secretInput && !approvalActions && !panel
      ? suggestion
      : null,
    draftKey,
    answerRef,
    setAnswer,
    "card",
  );
  const loginInput = secretInput && block.credential?.auth.type === "login";
  const decision = block.status === "answered" ? formatAnsweredState(
    block.answer, Boolean(block.approvalEffectId), secretInput,
    askActions?.find((action) => action.id === block.answer)?.outcome, askActions,
  ) : undefined;
  const secretLabel = loginInput ? t`Password` : secretFieldLabel(block.purpose);

  async function submitAnswer(value: string) {
    if (submitting) return;
    if (secretInput ? value.length === 0 : !value.trim()) return;
    const submitUsername = loginInput ? username.trim() : undefined;
    if (loginInput && !submitUsername) return;
    const submitValue = value;
    setPendingAction(secretInput ? "submit" : submitValue);
    setError(null);
    if (secretInput) {
      setAnswer("");
      setUsername("");
    }
    try {
      await onAnswer(submitValue, submitUsername);
    } catch (err) {
      // A secret answer's failure may echo the secret, so never show its message.
      setError(
        secretInput
          ? t`Could not submit this answer`
          : errorText(err, t`Could not submit this answer`),
      );
    } finally {
      setPendingAction(null);
    }
  }

  async function submitForm(action: AskFormResponse["action"]) {
    if (submitting || !block.requestedSchema) return;
    setError(null);
    try {
      const response = parseAskFormResponse(
        block.requestedSchema,
        action === "accept"
          ? { action, content: askFormContent(block.requestedSchema, formValues) }
          : { action },
      );
      setPendingAction(action);
      await onAnswer(response);
    } catch (cause) {
      setError(errorText(cause, t`Could not submit this answer`));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <fieldset
      data-testid={secretInput ? "secret-ask-card" : undefined}
      aria-label={block.mailReply ? t`Mail` : reviewTitle}
      className="min-w-0 w-full max-w-2xl rounded-2xl border border-border bg-card px-3 py-3 sm:px-5 sm:py-4"
    >
      {block.mailReply ? (
        <MailReplyAskContent
          reply={block.mailReply}
          canAnswer={canAnswer}
          onAnswer={onAnswer}
          draftKey={draftKey}
        />
      ) : (
        <>
          <div className="text-base leading-relaxed text-foreground">
            <ChatMarkdown>
              {title}
            </ChatMarkdown>
          </div>
          {secretInput && block.credential ? (
            <div
              data-testid="secret-ask-destination"
              className="mt-2 break-all text-[13px] text-muted-foreground"
            >
              {block.credential.auth.type === "command"
                ? `${t`Command variable`} · $${commandVariableName(block.credential.name)}`
                : block.credential.origin}
            </div>
          ) : null}
          {quoted.length && canAnswer && block.status !== "answered" ? (
            // An email waiting to go out reads as written, quoted, with who it is for.
            <div className="space-y-3">
              <EmailPreview emails={quoted} />
              {block.emailFacts?.length ? (
                // Each fact the emails state, beside the saved words it was checked against.
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground">
                    <Plural
                      value={block.emailFacts.length}
                      one="Where # fact comes from"
                      other="Where # facts come from"
                    />
                  </summary>
                  <ul className="mt-2 space-y-2">
                    {block.emailFacts.map((fact, index) => (
                      <li key={index} className="min-w-0 [overflow-wrap:anywhere]">
                        <span>{fact.claim}</span>
                        <span className="block text-[13px] text-muted-foreground">
                          {fact.source === "role"
                            ? t`Job brief`
                            : fact.source === "company"
                              ? t`Company`
                              : t`You said`}
                          {" · “"}
                          {fact.quote}
                          {"”"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {unquoted > 0 ? (
                <p className="text-[13px] text-muted-foreground">
                  <Plural
                    value={unquoted}
                    one="# more email in the details"
                    other="# more emails in the details"
                  />
                </p>
              ) : null}
              {/* Numbered emails (a test, a change of the role's emails) show everything above. */}
              {block.detail && !quoted.every((email) => email.step) ? (
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground">
                    <Trans>View details</Trans>
                  </summary>
                  <pre className="mt-2 min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-muted px-3 py-3 font-sans">
                    {block.detail}
                  </pre>
                </details>
              ) : null}
            </div>
          ) : block.detail &&
            !secretInput &&
            (block.approvalEffectId
              ? canAnswer && block.status !== "answered"
              : canAnswer || block.status === "answered") ? (
            <pre className="mt-3 min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-muted px-3 py-3 font-sans text-sm leading-relaxed text-foreground">
              {block.detail}
            </pre>
          ) : null}
          {(!canAnswer || block.status === "answered") && block.approvalEffectId && block.detail && !secretInput ? (
            <details data-approval-id={block.approvalEffectId} className="mt-3 text-sm">
              <summary className="cursor-pointer [overflow-wrap:anywhere]">
                <Trans>View details</Trans>{posted !== undefined && <> · {posted}</>} · {decision ?? t`No longer active`} · {context || title}
              </summary>
              <pre className="mt-2 min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-muted px-3 py-3 font-sans">{block.detail}</pre>
            </details>
          ) : null}
          {panel ? <div className="mt-3.5">{panel}</div> : null}
          {block.status === "answered" ? (
            <div className="mt-3.5 whitespace-pre-wrap text-[13.5px] font-medium text-success">
              {decision}
            </div>
          ) : !canAnswer ? (
            <div className="mt-3.5 text-[13.5px] font-medium text-muted-foreground">
              <InactiveAsk />
            </div>
          ) : block.requestedSchema ? (
            <form
              className="mt-3.5 flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void submitForm("accept");
              }}
            >
              {Object.entries(block.requestedSchema.properties).map(([name, field], index) => {
                const id = `${formId}-${index}`;
                const label = field.title ?? name;
                const required = block.requestedSchema!.required?.includes(name);
                const options = askFormOptions(field);
                const value = formValues[name];
                const setValue = (next: AskFormContent[string] | undefined) =>
                  setFormValues((current) => {
                    const values = { ...current };
                    if (next === undefined) delete values[name];
                    else values[name] = next;
                    return values;
                  });
                return (
                  <fieldset key={name} className="min-w-0 space-y-2" disabled={submitting}>
                    <legend className="text-sm font-medium">
                      {label}
                      {required ? " *" : ""}
                    </legend>
                    {field.description ? (
                      <p id={`${id}-description`} className="text-sm text-muted-foreground">
                        {field.description}
                      </p>
                    ) : null}
                    {field.type === "array" ? (
                      options?.map((option) => (
                        <label key={option.value} className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            aria-label={option.label}
                            aria-describedby={field.description ? `${id}-description` : undefined}
                            checked={Array.isArray(value) && value.includes(option.value)}
                            onChange={(event) =>
                              setValue(
                                event.target.checked
                                  ? [...(Array.isArray(value) ? value : []), option.value]
                                  : (Array.isArray(value) ? value : []).filter(
                                      (item) => item !== option.value,
                                    ),
                              )
                            }
                          />
                          {option.label}
                        </label>
                      ))
                    ) : field.type === "boolean" ? (
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          aria-label={label}
                          checked={value === true}
                          onChange={(event) => setValue(event.target.checked)}
                        />
                        {label}
                      </label>
                    ) : options ? (
                      <select
                        id={id}
                        aria-label={label}
                        aria-required={required}
                        required={required}
                        aria-describedby={field.description ? `${id}-description` : undefined}
                        className="h-10 w-full rounded-md border border-input bg-background px-3 text-base"
                        value={
                          value === undefined
                            ? ""
                            : String(options.findIndex((option) => option.value === value))
                        }
                        onChange={(event) =>
                          setValue(
                            event.target.value === ""
                              ? undefined
                              : options[Number(event.target.value)]?.value,
                          )
                        }
                      >
                        <option value=""></option>
                        {options.map((option, optionIndex) => (
                          <option key={option.value} value={String(optionIndex)}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : field.type === "string" && !("format" in field && field.format) ? (
                      <Textarea
                        id={id}
                        aria-label={label}
                        aria-required={required}
                        required={required && "minLength" in field && (field.minLength ?? 0) > 0}
                        aria-describedby={field.description ? `${id}-description` : undefined}
                        value={typeof value === "string" ? value : ""}
                        onChange={(event) => setValue(event.target.value)}
                      />
                    ) : (
                      <Input
                        id={id}
                        aria-label={label}
                        aria-required={required}
                        // JSON Schema permits an explicitly empty plain string unless constrained.
                        required={
                          required &&
                          (field.type === "number" ||
                            field.type === "integer" ||
                            ("format" in field && Boolean(field.format)) ||
                            ("minLength" in field && (field.minLength ?? 0) > 0))
                        }
                        aria-describedby={field.description ? `${id}-description` : undefined}
                        type={
                          field.type === "number" || field.type === "integer"
                            ? "number"
                            : "format" in field
                              ? field.format === "uri"
                                ? "url"
                                : field.format === "email"
                                  ? "email"
                                  : field.format === "date"
                                    ? "date"
                                    : "text"
                              : "text"
                        }
                        step={field.type === "integer" ? 1 : "any"}
                        min={"minimum" in field ? field.minimum : undefined}
                        max={"maximum" in field ? field.maximum : undefined}
                        value={typeof value === "string" || typeof value === "number" ? value : ""}
                        onChange={(event) => setValue(event.target.value)}
                      />
                    )}
                  </fieldset>
                );
              })}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={submitting}>
                  {pendingAction === "accept" ? (
                    <Trans>Sending…</Trans>
                  ) : (
                    <Trans>Send answer</Trans>
                  )}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={submitting}
                  onClick={() => submitForm("decline")}
                >
                  <Trans>Decline</Trans>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={submitting}
                  onClick={() => submitForm("cancel")}
                >
                  <Trans>Cancel</Trans>
                </Button>
              </div>
            </form>
          ) : multiple ? (
            <div className="mt-3.5 space-y-1.5">
              {askActions!.map((action) => (
                // biome-ignore lint/a11y/noLabelWithoutControl: the Checkbox inside is the control.
                <label
                  key={action.id}
                  className="flex w-full cursor-pointer items-start gap-3 rounded-md border border-border px-3.5 py-3 text-base hover:bg-muted"
                >
                  <Checkbox
                    className="mt-1.5"
                    aria-label={action.description ? action.label : undefined}
                    aria-describedby={action.description ? `${choiceIdBase}-${action.id}` : undefined}
                    checked={picked.includes(action.id)}
                    disabled={submitting}
                    onCheckedChange={(checked) =>
                      setPicked((current) =>
                        checked
                          ? [...current, action.id]
                          : current.filter((id) => id !== action.id),
                      )
                    }
                  />
                  <span className="min-w-0">
                    <ChoiceText action={action} descriptionId={`${choiceIdBase}-${action.id}`} />
                  </span>
                </label>
              ))}
            </div>
          ) : askActions?.length ? (
            <div className="mt-3.5 space-y-1.5">
              {askActions.map((action, index) => {
                const button = (
                  <Button
                    key={action.id}
                    variant={
                      approvalActions ? (action.id === "allow" ? "default" : "outline") : "ghost"
                    }
                    className={
                      approvalActions
                        ? "h-auto w-full justify-start whitespace-normal px-3.5 py-3 text-start text-base font-normal"
                        : "h-auto min-h-10 w-full justify-start whitespace-normal rounded-lg py-1.5 ps-12 pe-1.5 text-start text-base font-normal hover:bg-muted"
                    }
                    disabled={submitting}
                    aria-label={action.description && !approvalActions ? action.label : undefined}
                    aria-describedby={
                      action.description && !approvalActions ? `${choiceIdBase}-${action.id}` : undefined
                    }
                    onClick={() => submitAnswer(action.id)}
                  >
                    {pendingAction === action.id ? (
                      <Trans>Sending…</Trans>
                    ) : approvalActions ? (
                      approvalActionLabel(action.id, action.label, action.outcome)
                    ) : (
                      <ChoiceText action={action} descriptionId={`${choiceIdBase}-${action.id}`} />
                    )}
                  </Button>
                );
                if (approvalActions) return button;
                // The letter sits beside the option, outside its name.
                return (
                  <div key={action.id} className="relative">
                    {button}
                    <span className="pointer-events-none absolute start-1.5 top-1.5">
                      <ChoiceLetter index={index} />
                    </span>
                  </div>
                );
              })}
            </div>
          ) : secretInput ? (
            <form
              className="mt-3.5 flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitAnswer(answer);
              }}
            >
              {loginInput ? (
                <Input
                  aria-label={t`Username`}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder={t`Username`}
                />
              ) : null}
              <Input
                aria-label={secretLabel}
                type="password"
                autoComplete="off"
                spellCheck={false}
                disabled={submitting}
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                placeholder={secretLabel}
              />
              <Button
                type="submit"
                className="self-start"
                disabled={answer.length === 0 || (loginInput && !username.trim()) || submitting}
              >
                {submitting ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
              </Button>
            </form>
          ) : null}
          {block.status !== "answered" &&
          canAnswer &&
          !panel &&
          !secretInput &&
          !approvalActions &&
          !block.requestedSchema ? (
            <form
              className={
                askActions?.length ? "mt-1.5 flex flex-col gap-2" : "mt-3.5 flex flex-col gap-2"
              }
              onSubmit={(event) => {
                event.preventDefault();
                void submitAnswer(typedAnswer);
              }}
            >
              {askActions?.length ? (
                // The last row of the list is the recruiter's own answer, typed in place.
                <div
                  className={
                    multiple
                      ? "flex items-start gap-3 rounded-md border border-border px-3.5 py-3"
                      : "flex items-start gap-3 rounded-lg px-1.5 py-1.5 focus-within:bg-muted"
                  }
                >
                  {multiple ? null : hint.text ? (
                    <PencilLine aria-hidden className="size-7 shrink-0 p-1.5 text-muted-foreground" />
                  ) : (
                    <ChoiceLetter index={askActions.length} />
                  )}
                  <Textarea
                    ref={answerRef}
                    aria-label={t`Answer`}
                    rows={1}
                    className="min-h-7 resize-none border-0 bg-transparent p-0 py-0.5 text-base leading-6 shadow-none focus-visible:ring-0 md:text-base dark:bg-transparent"
                    value={answer}
                    disabled={submitting}
                    onChange={(event) => setAnswer(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (hint.handleKey(event)) return;
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        void submitAnswer(typedAnswer);
                      }
                    }}
                    placeholder={hint.text ?? t`Something else`}
                  />
                  {hint.button}
                </div>
              ) : (
                <Textarea
                  ref={answerRef}
                  aria-label={t`Answer`}
                  className="text-base leading-relaxed md:text-base"
                  value={answer}
                  disabled={submitting}
                  onChange={(event) => setAnswer(event.target.value)}
                  onKeyDown={hint.handleKey}
                  placeholder={hint.text ?? t`Type your answer`}
                />
              )}
              {!askActions?.length && hint.button}
              {!askActions?.length || multiple || answer.trim() ? (
                <Button
                  type="submit"
                  className="self-start"
                  disabled={!typedAnswer.trim() || submitting}
                >
                  {submitting ? <Trans>Sending…</Trans> : <Trans>Send answer</Trans>}
                </Button>
              ) : null}
            </form>
          ) : null}
          {error ? <p className="mt-3 text-[13px] text-destructive">{error}</p> : null}
        </>
      )}
    </fieldset>
  );
}
