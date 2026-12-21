import type { ConnectorTool } from "@rakazo/adapter-kit";
import { tool as tool_add_mcp_server } from "./add_mcp_server/index.js";
import { tool as tool_allow_computer_site } from "./allow_computer_site/index.js";
import { tool as tool_archive_bot } from "./archive_bot/index.js";
import { tool as tool_artifact_read } from "./artifact_read/index.js";
import { tool as tool_ask_user } from "./ask_user/index.js";
import { tool as tool_attach_file } from "./attach_file/index.js";
import { tool as tool_board_tickets } from "./board_tickets/index.js";
import { tool as tool_browser_act } from "./browser_act/index.js";
import { tool as tool_browser_navigate } from "./browser_navigate/index.js";
import { tool as tool_browser_snapshot } from "./browser_snapshot/index.js";
import { tool as tool_canvas_read } from "./canvas_read/index.js";
import { tool as tool_canvas_write } from "./canvas_write/index.js";
import { tool as tool_cloud_agent_cancel } from "./cloud_agent_cancel/index.js";
import { tool as tool_cloud_agent_launch } from "./cloud_agent_launch/index.js";
import { tool as tool_cloud_agent_reply } from "./cloud_agent_reply/index.js";
import { tool as tool_cloud_agent_status } from "./cloud_agent_status/index.js";
import { tool as tool_computer_act } from "./computer_act/index.js";
import { tool as tool_computer_observe } from "./computer_observe/index.js";
import { tool as tool_create_poll } from "./create_poll/index.js";
import { tool as tool_create_space } from "./create_space/index.js";
import { tool as tool_delegate_work } from "./delegate_work/index.js";
import { tool as tool_end_call } from "./end_call/index.js";
import { tool as tool_forget_secret } from "./forget_secret/index.js";
import { tool as tool_launch_app } from "./launch_app/index.js";
import { tool as tool_list_files } from "./list_files/index.js";
import { tool as tool_list_secrets } from "./list_secrets/index.js";
import { tool as tool_memory } from "./memory/index.js";
import { tool as tool_message_user } from "./message_user/index.js";
import { tool as tool_open_path } from "./open_path/index.js";
import { tool as tool_read_file } from "./read_file/index.js";
import { tool as tool_read_history } from "./read_history/index.js";
import { tool as tool_recruiting_account_spending } from "./recruiting_account_spending/index.js";
import { tool as tool_recruiting_candidates } from "./recruiting_candidates/index.js";
import { tool as tool_recruiting_crm_import } from "./recruiting_crm_import/index.js";
import { tool as tool_recruiting_crm_target } from "./recruiting_crm_target/index.js";
import { tool as tool_recruiting_export_people } from "./recruiting_export_people/index.js";
import { tool as tool_recruiting_feedback } from "./recruiting_feedback/index.js";
import { tool as tool_recruiting_notes } from "./recruiting_notes/index.js";
import { tool as tool_recruiting_personal_skills } from "./recruiting_personal_skills/index.js";
import { tool as tool_recruiting_profiles } from "./recruiting_profiles/index.js";
import { tool as tool_recruiting_reminders } from "./recruiting_reminders/index.js";
import { tool as tool_recruiting_research } from "./recruiting_research/index.js";
import { tool as tool_recruiting_role } from "./recruiting_role/index.js";
import { tool as tool_recruiting_scheduling } from "./recruiting_scheduling/index.js";
import { tool as tool_recruiting_shortlist } from "./recruiting_shortlist/index.js";
import { tool as tool_render_plot } from "./render_plot/index.js";
import { tool as tool_render_view } from "./render_view/index.js";
import { tool as tool_request_connection } from "./request_connection/index.js";
import { tool as tool_request_secret } from "./request_secret/index.js";
import { tool as tool_request_takeover } from "./request_takeover/index.js";
import { tool as tool_schedule_cancel } from "./schedule_cancel/index.js";
import { tool as tool_schedule_create } from "./schedule_create/index.js";
import { tool as tool_schedule_list } from "./schedule_list/index.js";
import { tool as tool_schedule_update } from "./schedule_update/index.js";
import { tool as tool_scratchpad } from "./scratchpad/index.js";
import { tool as tool_search_history } from "./search_history/index.js";
import { tool as tool_secret_request } from "./secret_request/index.js";
import { tool as tool_shell } from "./shell/index.js";
import { tool as tool_spawn_bot } from "./spawn_bot/index.js";
import { tool as tool_standing_choices } from "./standing_choices/index.js";
import { tool as tool_stop_work } from "./stop_work/index.js";
import { tool as tool_task_catalog } from "./task_catalog/index.js";
import { tool as tool_ticket_comment } from "./ticket_comment/index.js";
import { tool as tool_ticket_create } from "./ticket_create/index.js";
import { tool as tool_ticket_get } from "./ticket_get/index.js";
import { tool as tool_ticket_update } from "./ticket_update/index.js";
import { tool as tool_update_bot } from "./update_bot/index.js";
import { tool as tool_vote_poll } from "./vote_poll/index.js";
import { tool as tool_wait_for_work } from "./wait_for_work/index.js";
import { tool as tool_web_fetch } from "./web_fetch/index.js";
import { tool as tool_web_search } from "./web_search/index.js";
import { tool as tool_write_file } from "./write_file/index.js";

/** Every exposed built-in tool, in the order the model has always been offered them. */
export const builtinAgentTools: ConnectorTool[] = [
  tool_artifact_read,
  tool_computer_observe,
  tool_computer_act,
  tool_browser_navigate,
  tool_browser_snapshot,
  tool_browser_act,
  tool_list_files,
  tool_read_file,
  tool_write_file,
  tool_attach_file,
  tool_shell,
  tool_open_path,
  tool_launch_app,
  tool_request_takeover,
  tool_ask_user,
  tool_create_poll,
  tool_vote_poll,
  tool_request_connection,
  tool_message_user,
  tool_request_secret,
  tool_list_secrets,
  tool_secret_request,
  tool_allow_computer_site,
  tool_forget_secret,
  tool_render_plot,
  tool_render_view,
  tool_canvas_write,
  tool_canvas_read,
  tool_add_mcp_server,
  tool_memory,
  tool_recruiting_personal_skills,
  tool_recruiting_account_spending,
  tool_recruiting_role,
  tool_recruiting_candidates,
  tool_recruiting_export_people,
  tool_recruiting_shortlist,
  tool_recruiting_research,
  tool_recruiting_crm_target,
  tool_recruiting_crm_import,
  tool_recruiting_scheduling,
  tool_recruiting_reminders,
  tool_recruiting_notes,
  tool_recruiting_profiles,
  tool_recruiting_feedback,
  tool_web_search,
  tool_web_fetch,
  tool_cloud_agent_launch,
  tool_wait_for_work,
  tool_cloud_agent_status,
  tool_cloud_agent_reply,
  tool_cloud_agent_cancel,
  tool_search_history,
  tool_read_history,
  tool_task_catalog,
  tool_scratchpad,
  tool_board_tickets,
  tool_ticket_get,
  tool_ticket_create,
  tool_ticket_update,
  tool_ticket_comment,
  tool_schedule_create,
  tool_schedule_list,
  tool_schedule_update,
  tool_schedule_cancel,
  tool_standing_choices,
  tool_end_call,
  tool_create_space,
  tool_spawn_bot,
  tool_update_bot,
  tool_archive_bot,
  tool_delegate_work,
  tool_stop_work,
];
