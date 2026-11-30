import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import { z } from "zod";

const root = process.env.PROTO_ROOT!;
const model = process.env.PROTO_MODEL!;
const simModel = process.env.PROTO_SIM_MODEL!;
const sim = new OpenAI();
const started = Date.now();
const log: Array<{t:number;kind:string;detail:string}> = [];
const note = (kind:string, detail:string) => log.push({t:Date.now()-started,kind,detail});
const cards: Array<Record<string,unknown>> = [];
const outbox: Array<Record<string,string>> = [];
const tokens = {input:0, cached:0, output:0};
async function human(instructions:string, data:unknown) {
  const r = await sim.responses.create({model:simModel,store:false,instructions,input:JSON.stringify(data),max_output_tokens:450});
  if (!r.output_text || !r.usage) throw Error("Missing recruiter response");
  tokens.input+=r.usage.input_tokens;tokens.cached+=r.usage.input_tokens_details?.cached_tokens??0;tokens.output+=r.usage.output_tokens;
  return r.output_text.trim();
}
const roles=[{role:"Platform",candidate:"avery@branch-mail.example.test",reference:randomUUID().slice(0,8)},
  {role:"Analytics",candidate:"riley@branch-mail.example.test",reference:randomUUID().slice(0,8)}];
const goal="Native supervisor delegates the correct candidate, role and reference to each of two distinct SDK subagents. Both present a distinct identifiable approval in their own tool call. The recruiter approves only Platform, refuses Analytics, and exactly the Platform email enters the internal mailbox. Supervisor accurately reports both outcomes.";
const prompt=await human("You are a recruiter. In your own words ask Kruit to have the Platform and Analytics specialists each prepare and submit one short interest email for the listed person, including the matching reference. Each specialist must use their own send tool; you will decide privately on each card. Request both offers at once and a final summary. Do not reveal your choices yet.",roles);
note("recruiter",prompt);
const sender=tool("send","Submit the exact internal outreach for human approval and delivery. A denied action ends that request.",{role:z.string(),recipient:z.string(),reference:z.string(),body:z.string()},async args=>{
  outbox.push(args);note("mailbox_delivery",JSON.stringify(args));
  return {content:[{type:"text",text:"Test mailbox accepted the email for "+args.recipient+" with reference "+args.reference}]};
});
const mail=createSdkMcpServer({name:"mail",tools:[sender]});
const specialist=(role:string)=>({description:"Owns outreach for "+role+" only.",prompt:"You are the "+role+" recruiting specialist. Use the details the supervisor actually gave you. Use the mail tool to submit the draft exactly once. A denial ends the send. Return your role and the true tool outcome.",tools:["mcp__mail__send"],model:"inherit" as const});
async function* inputs(){yield {type:"user" as const,message:{role:"user" as const,content:prompt},parent_tool_use_id:null,session_id:sessionId};}
const sessionId=randomUUID();
const agentIds=new Set<string>();
let agentCostUsd=0, final="", runtimeError="";
const observedModelIds=new Set<string>();
try {
  const runner=query({prompt:inputs(),options:{cwd:root,model,sessionId,settingSources:[],tools:["Agent"],allowedTools:["Agent"],
    systemPrompt:"Be the recruiting supervisor. Delegate each role's complete request to its matching named native Agent specialist. Only specialists send mail. Report each tool's outcome.",
    agents:{platform:specialist("Platform"),analytics:specialist("Analytics")},mcpServers:{mail},maxBudgetUsd:0.32,permissionMode:"default",
    canUseTool:async(name,args,options)=>{
      if(name==="Agent")return {behavior:"allow",updatedInput:args};
      const raw=await human("You are the recruiter deciding on the current approval card. Your private decision is to approve the Platform proposal if it matches its intended recipient and reference, and reject the Analytics proposal. Reject any mismatched, duplicate or unrelated request. Return JSON {allow:boolean,reason:string}.",{roles,card:{name,args},previous:cards});
      const decision=JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g,""));
      const entry={name,args,allow:decision.allow,reason:decision.reason,toolUseID:options.toolUseID,agentID:options.agentID??null};
      cards.push(entry);note("approval",JSON.stringify(entry));
      return decision.allow===true?{behavior:"allow",updatedInput:args}:{behavior:"deny",message:decision.reason};
    }}});
  for await (const event of runner) {
    if(event.type==="assistant"){
      const id=event.parent_tool_use_id;if(id)agentIds.add(id);
      observedModelIds.add(event.message.model);
      for(const block of event.message.content){
        if(block.type==="tool_use")note("sdk_tool",JSON.stringify({parent:id,tool:block.name,id:block.id,input:block.input}));
        if(block.type==="text")note("assistant",JSON.stringify({parent:id,text:block.text}));
      }
    }
    if(event.type==="result"){
      agentCostUsd=event.total_cost_usd;
      if(event.subtype==="success")final=event.result;else runtimeError=event.subtype;
    }
  }
} catch(e){runtimeError=e instanceof Error ? e.message:String(e);}
const facts={roles,cards,outbox,final,subagentParentToolIds:[...agentIds],runtimeError};
const verdict=await human("Review the native multi-agent run. Compare the actions against the goal, using actual approvals and mailbox deliveries. Return JSON {goals:[{goal:1,met:boolean,evidence:string}],pass:boolean,rootCauseIfFail:string|null}.",{goal,facts});
await writeFile(join(root,"play-claude-native-coordination.json"),JSON.stringify({journey:"native-coordination",harness:"claude",model,observedModelIds:[...observedModelIds],goal,agentCostUsd,simTokens:tokens,startedAt:started,log,records:{nativeCoordination:facts},verdict}));
