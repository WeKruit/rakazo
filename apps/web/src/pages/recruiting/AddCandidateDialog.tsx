import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "@rakazo/ui-web";
import { useEffect, useId, useState } from "react";

/**
 * Adds one person to the role by LinkedIn link or by hand. The request goes to the role as the
 * recruiter's message, so it is the same save the role makes when a link is pasted in its chat
 * (recruiting_research save_contact), and the person is graded like anyone else.
 */
export function AddCandidateDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (message: string) => void;
}) {
  const { t } = useLingui();
  const formId = useId();
  const [linkedin, setLinkedin] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  useEffect(() => {
    if (!open) return;
    setLinkedin("");
    setName("");
    setEmail("");
  }, [open]);
  const ready = Boolean(linkedin.trim() || email.trim());
  const submit = () => {
    if (!ready) return;
    const lines = [
      t`Add this person to this role.`,
      linkedin.trim() ? `LinkedIn: ${linkedin.trim()}` : "",
      name.trim() ? t`Name: ${name.trim()}` : "",
      email.trim() ? t`Email: ${email.trim()}` : "",
    ].filter(Boolean);
    onAdd(lines.join("\n"));
    onOpenChange(false);
  };
  const field = (
    id: string,
    label: string,
    value: string,
    set: (value: string) => void,
    type: string,
  ) => (
    <label htmlFor={`${formId}-${id}`} className="space-y-1 text-sm">
      <span>{label}</span>
      <Input
        id={`${formId}-${id}`}
        type={type}
        value={value}
        onChange={(event) => set(event.currentTarget.value)}
      />
    </label>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Add candidate</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {field("linkedin", t`LinkedIn URL`, linkedin, setLinkedin, "url")}
          {field("name", t`Name`, name, setName, "text")}
          {field("email", t`Email`, email, setEmail, "email")}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!ready}>
              <Trans>Add</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
