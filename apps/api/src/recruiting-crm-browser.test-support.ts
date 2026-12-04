export const org = "10000000-0000-4000-8000-000000000001";
export const roleId = "20000000-0000-4000-8000-000000000002";
export const clientId = "30000000-0000-4000-8000-000000000003";
export const candidateId = "40000000-0000-4000-8000-000000000004";

export function crmBrowserResults(): Record<string, unknown> {
  return {
    list_crm_candidate_messages: [],
    list_crm_memberships: [
      { organization_id: org, role: "recruiter", organizations: { name: "Example" } },
    ],
    list_crm_roles: [
      {
        client_id: clientId,
        client_label: "Actual client",
        roles: [{ role_spec_id: roleId, role_label: "Actual role", summary: "Saved summary" }],
      },
    ],
    get_crm_role: {
      role_spec_id: roleId,
      client_id: clientId,
      client_label: "Actual client",
      role_label: "Actual role",
      summary: "Saved summary",
      description: null,
      jd_text: "Saved full JD",
      jd_url: null,
    },
    list_crm_candidates: {
      total: 2,
      rows: [
        {
          candidate_id: candidateId,
          full_name: "Stored person",
          email: null,
          phone: null,
          linkedin_url: null,
          location: null,
          headline: null,
          stage: null,
          contact_status: "no contact found",
          outreach_status: "not contacted",
          role_spec_id: null,
          client_label: "Actual client",
          role_label: "Actual role",
        },
      ],
    },
    list_crm_candidate_correspondence: {
      organization_id: org,
      candidate_id: candidateId,
      pagination: "offset",
      next_cursor: null,
      messages: [
        {
          id: "original-mail",
          organization_id: org,
          candidate_id: candidateId,
          lead_email: null,
          thread_id: "opaque-original-thread",
          direction: "received",
          timestamp_email: "2026-10-22T00:00:00Z",
          campaign_id: null,
          from_address: null,
          to_address: null,
          subject: null,
          body_text: "Stored actual body",
        },
      ],
    },
  };
}
