import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingNotesToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_notes",
  description:
    'Private notes and candidate materials for this role (nothing is sent). Operations:\n- list {candidateKeys (1-10),roleId?} | create {candidateKey,body,roleId?,artifactIds?} | update {id,body,artifactIds?} | delete {id}: notes, newest first; candidateKey is "sourced:<key>" or "crm:<id>".\n- tag_contacts: Contacts page tags by personKey.\n- list_materials {roleId,candidateKeys}: each person\'s filed originals, current résumé and contacts, with resumesToReview.\n- archive_material: file one item from an email (sourceId, providerMessageId, ownerEmail, category, source; contacts take channel, address, preferredContact; a résumé takes resumeProfile and currentResume when stated current; an inline one uses source {kind:"text_range",startText,endText}).\n- read_mail_files {original}: the attachment artifactIds of an email; resolve_mail_materials: close an email\'s filing with materialReceiptIds, no_new_material or needs_clarification; read_mail_disposition: its prior state.\n- list_contact_addresses | confirm_contact_address: confirmed role addresses and delivery threads.\nRead originals with artifact_read; link notes with the returned notesPage.',
  inputSchema: z.toJSONSchema(RecruitingNotesToolInputSchema, { io: "input" }),
};
