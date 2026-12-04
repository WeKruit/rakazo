export const ORDINARY_CRM_WRITES = new Set([
  "crm_bind_candidate_role",
  "crm_update_candidate_stage",
  "crm_append_candidate_note",
]);
export const NATIVE_CRM_WRITES = new Set(["crm_import_candidate", ...ORDINARY_CRM_WRITES]);
