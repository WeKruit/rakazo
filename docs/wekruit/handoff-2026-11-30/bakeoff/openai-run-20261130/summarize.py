import json,glob,re,statistics,sys
mods={
"1 Open role + first ten":"jd-opens-role-en,jd-searches-first,jd-zh-must-have,jd-upload-pdf,jd-link-opens-role,language-must-have,import-candidates-csv,role-housekeeping,where-is-my-role,single-role-whole-flow",
"2 Search / feedback rounds":"us-recruiter-feedback-round,feedback-on-some-people,stressed-point-few-meet,five-asks-one-role,industry-and-what-they-built,long-search-finishes,requirement-change-mid-search,steer-while-searching,edit-requirements-while-searching,stop-while-searching,recheck-on-new-requirements,market-runs-dry,big-ask-split,big-ask-limits-honest,plain-round-one-count,stop-button-then-type,verify-musthave-evidence-list",
"3 Email lookup":"find-email-lookup,email-lookup-reused",
"4 Outreach + sending":"send-at-night,send-through-blip,batch-send-own-roles,large-account-pick-people,template-then-send,send-which-role,email-states-the-role,template-which-role,korean-recruiter-template,template-sign-with-my-name,no-made-up-details,stop-after-approve,deny-then-change-and-send,team-has-no-email,email-no-mailbox-zh,email-onboarded-no-mailbox,no-sender-next-step,gmail-batch-one-card,pause-outreach,send-during-blip-honest,do-not-contact-button,did-you-really-send,no-helper-names,team-stuck-tell-me",
"5 Candidate replies":"candidate-conversation,candidate-writes-twice,on-hold-candidate-replies,candidate-question-memory,candidate-long-conversation,away-then-catch-up",
"6 Scheduling":"schedule-interview,book-interview-one-confirm,calendar-not-connected,role-books-interview",
"7 Memory":"memory-signature,what-you-remember,requirement-from-main-chat",
"8 Cards":"typed-yes-on-send-card,typed-wait-on-send-card,typed-edit-on-send-card,unrelated-question-beside-card,connect-card-after-typing,change-card-answer,role-card-once,card-waits-while-away",
"9 Main chat basics":"progress-and-where,first-timer-no-gmail,change-mind-mid-run,first-words-zh,first-words-en,lone-question-mark,agent-mentions,off-path-asks-zh,two-asks-one-message,two-asks-back-to-back,cannot-do-that-honestly,switch-language-midway,no-tool-many-forms,push-back-on-correct-answer,same-ask-twice,what-happened-since-yesterday,whats-it-doing-now,plain-refusals,role-page-plain-words,requirement-change-old-people,every-page-tour,mobile-first-look,mobile-open-role-chat"}
res={}
for f in sorted(glob.glob('/tmp/claude-0/oai-run/play-openai-agents-sdk-*.json')):
  r=json.load(open(f)); v=r['verdict']; m=re.search(r'\{.*\}',v,re.S)
  try: vj=json.loads(m.group(0))
  except Exception: vj={'pass':None,'rootCauseIfFail':'judge output unparsable'}
  res[r['journey']]=dict(r=r,v=vj)
want=sys.argv[1:] 
allfr=[];allcold=[];cost=0;rss=[];srch=0
for mod,js in mods.items():
  js=js.split(','); done=[j for j in js if j in res]
  if want and mod[0] not in want: continue
  p=sum(1 for j in done if res[j]['v'].get('pass'))
  print(f"\n## {mod}: {p}/{len(done)} pass ({len(js)-len(done)} not finished)")
  for j in js:
    if j not in res: print(f"- {j}: not run yet"); continue
    r=res[j]['r']; v=res[j]['v']
    fr=[t['firstTextMs'] for t in r['turns'] if t.get('firstTextMs') is not None]
    allfr+=fr; allcold.append(r['coldStartMs']); cost+=r['agentCostUsd']; rss.append(r['peakChildRssKb']); srch+=r['searchRuns']
    unmet=[g for g in v.get('goals',[]) if not g.get('met')]
    print(f"- {j}: {'PASS' if v.get('pass') else 'FAIL'} | 1st reply med {statistics.median(fr)/1000 if fr else -1:.1f}s | ${r['agentCostUsd']:.2f} | search {r['searchRuns']}" + ("" if v.get('pass') else f" | {v.get('rootCauseIfFail','')}") )
    if not v.get('pass'):
      for g in unmet: print(f"    goal {g.get('goal')}: {g.get('evidence','')[:260]}")
if allfr:
  print(f"\nTOTAL plays {len(allcold)} | first reply median {statistics.median(allfr)/1000:.1f}s p90 {sorted(allfr)[int(len(allfr)*.9)]/1000:.1f}s | cold start median {statistics.median(allcold)} ms | agent cost ${cost:.2f} | peak child RSS max {max(rss)} kB | searches {srch}")
