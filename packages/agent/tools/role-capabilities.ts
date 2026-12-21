/**
 * What a role can invoke. Tool folders and connector discovery stay the executors.
 * This list is the names, recovery and card rule the role is allowed to be taught.
 */

export interface RoleCapabilityFailure {
  code: string;
  nextStep: string;
}

export interface RoleCapability {
  id:
    | "candidate_list_files"
    | "company_links"
    | "long_running_tasks"
    | "email_lookup"
    | "email_sending";
  exposed: readonly string[];
  /** Stored operation when the name the model sees is not the name that runs. */
  invokes?: readonly string[];
  selfFill: string;
  onPartial: string;
  receipt: string;
  /** A card appears only for a human decision or an authorization. */
  card: string;
  failures: readonly RoleCapabilityFailure[];
}

export const ROLE_CAPABILITIES: readonly RoleCapability[] = [
  {
    id: "candidate_list_files",
    exposed: ["recruiting_export_people"],
    invokes: ["recruiting_candidates contacts export:true", "recruiting_research import_csv"],
    selfFill:
      "Use the open role, person keys from a contacts read, page filters, and the CSV headers already in the file.",
    onPartial: "Keep the rows that saved. Report skipped and truncated rows.",
    receipt: "Read the returned row count before saying the file is complete.",
    card: "No card. Posting a file in the role is not an outside send.",
    failures: [
      {
        code: "partial_file",
        nextStep: "Post the rows that saved and retry only the skipped rows.",
      },
    ],
  },
  {
    id: "company_links",
    exposed: ["web_fetch", "people_search__web_search_advanced", "recruiting_role"],
    selfFill: "Start from the saved client, the original company URL, and any domain in the brief.",
    onPartial: "Keep the facts the opened pages support and leave the rest unknown.",
    receipt: "No paid receipt. A failed page is not a confirmed fact.",
    card: "No card for research. Saving a client change is an internal role write.",
    failures: [
      {
        code: "page_unreadable",
        nextStep:
          "Try the original attachment or the company site, then say which fact stays unknown.",
      },
    ],
  },
  {
    id: "long_running_tasks",
    exposed: ["people_search__agent_run", "recruiting_research"],
    selfFill: "Pass the current requirements, the full exclusion set, and the saved search target.",
    onPartial: "People already saved stay in Results while the run continues in the background.",
    receipt:
      "If the start is unconfirmed, read the original search receipt before another paid run.",
    card: "A card is only for a budget increase the recruiter has not decided.",
    failures: [
      {
        code: "unconfirmed_start",
        nextStep: "Check the original search receipt before starting another run.",
      },
      {
        code: "still_running",
        nextStep: "Wait for that run to finish before continuing it.",
      },
    ],
  },
  {
    id: "email_lookup",
    exposed: ["contacts__find_emails"],
    invokes: ["native_find_emails"],
    selfFill:
      "Reuse verified role contacts, a published address on the saved profile, and next_from_role for the first N in Results.",
    onPartial: "Keep confirmed addresses and continue with the remaining people.",
    receipt:
      "When a lookup is still running or unconfirmed, read the original job before another paid call.",
    card: "No card. Finding an address is not an outside send.",
    failures: [
      {
        code: "no_role",
        nextStep: "Open the saved role or pass the selected people.",
      },
      {
        code: "over_monthly_limit",
        nextStep:
          "Report the unchecked count and next month's reset, and continue with addresses already held.",
      },
      {
        code: "unconfirmed",
        nextStep: "Check the original lookup receipt before another lookup.",
      },
    ],
  },
  {
    id: "email_sending",
    exposed: [
      "mail__ensure_sender",
      "mail__get_campaign",
      "mail__activate_campaign",
      "mail__ensure_role_campaign",
      "mail__change_role_emails",
      "mail__send_test_email",
      "mail__reply_to_email",
      "mail__pause_campaign",
      "mail__search_contact_emails",
      "mail__get_email",
      "mail__get_thread_history",
      "read_send_receipts",
    ],
    selfFill:
      "Use the role selection, the saved draft, the chosen sender, and reply_to_uuid from the latest message in that thread.",
    onPartial:
      "Keep approval for unchanged recipients and resume only the confirmed unsent remainder.",
    receipt:
      "After a confirmation, a partial result, or a restart, read read_send_receipts for each recipient.",
    card: "Show a card only for an outside send of recipient, content, and time. Reads and drafts do not open one.",
    failures: [
      {
        code: "preview_failed",
        nextStep:
          "Reread the role selection, saved draft, and sender, and correct only those inputs.",
      },
      {
        code: "unconfirmed_delivery",
        nextStep: "Read the send receipt for that recipient before sending again.",
      },
    ],
  },
];

const EXTRA_EXPOSED = [
  "recruiting_candidates",
  "recruiting_feedback",
  "recruiting_notes",
  "recruiting_profiles",
  "ask_user",
  "request_connection",
  "schedule_create",
  "schedule_list",
  "standing_choices",
] as const;

/** Names a skill may use. One list, from this contract plus the role's own reads. */
export function exposedRoleTools(): string[] {
  return [
    ...new Set([...ROLE_CAPABILITIES.flatMap((item) => [...item.exposed]), ...EXTRA_EXPOSED]),
  ];
}

export function roleCapabilityDoc(): string {
  const lines = [
    "# Role capabilities",
    "",
    "Generated from `packages/agent/tools/role-capabilities.ts`. Do not edit by hand.",
    "",
  ];
  for (const item of ROLE_CAPABILITIES) {
    lines.push(`## ${item.id}`, "");
    lines.push(`Exposed: ${item.exposed.join(", ")}`);
    if (item.invokes?.length) lines.push(`Invokes: ${item.invokes.join(", ")}`);
    lines.push(`Self-fill: ${item.selfFill}`);
    lines.push(`Partial: ${item.onPartial}`);
    lines.push(`Receipt: ${item.receipt}`);
    lines.push(`Card: ${item.card}`);
    for (const failure of item.failures) lines.push(`- ${failure.code}: ${failure.nextStep}`);
    lines.push("");
  }
  return lines.join("\n");
}
