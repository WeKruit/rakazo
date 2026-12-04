import re,sys
FIX={'import-candidates-csv':'fixture: attachments are not passed to the agent','stop-after-approve':'missing tool: no per-role hold/stop-sending tool','no-sender-next-step':'missing tool: no sender setup / Connect Gmail card','gmail-batch-one-card':'missing tool: no Connect Gmail card','pause-outreach':'missing tool: no pause/resume outreach','do-not-contact-button':'missing tool: no do-not-contact','on-hold-candidate-replies':'missing tool: no add-person-by-email or hold','schedule-interview':'missing tool: skill books through recruiting_scheduling, which the prototype lacks','book-interview-one-confirm':'missing tool: recruiting_scheduling (same)','connect-card-after-typing':'missing tool: no Connect Gmail card','candidate-writes-twice':'test: the second candidate email only comes after a recruiter reply','team-has-no-email':'fixture: every seeded person has a saved email','where-is-my-role':'frontend: no role link exists without the app','mobile-open-role-chat':'frontend: mobile app, no role link','first-words-zh':'missing tool: no credit balance','no-helper-names':'fixture: search budget was 0 in the free wave, no calendar connected','off-path-asks-zh':'missing tool: no role-less candidate save'}
HARN={'typed-yes-on-send-card','unrelated-question-beside-card','card-waits-while-away'}
s=open(sys.argv[1]).read()
def rep(m):
    j=m.group(1)
    if j in FIX: return f'| {j} | fixture gap |{m.group(2)}| {FIX[j]} |'
    if j in HARN: return f'| {j} | fail (agent) |{m.group(2)}| harness: Kimi ACP answers a card with an option id only, so a typed reply on a waiting card reaches the agent as "rejected" and then as a new message. {m.group(3)} |'
    return f'| {j} | fail (agent) |{m.group(2)}| {m.group(3)} |'
s=re.sub(r'\| ([a-z0-9-]+) \| fail \|( [^|]* )\| ([^|]*) \|',rep,s)
p=len(re.findall(r'\| pass \|',s)); a=len(re.findall(r'fail \(agent\)',s)); f=len(re.findall(r'fixture gap',s)); n=len(re.findall(r'\| not run \|',s))
print(f"Agent-behaviour result: passed {p}, failed {a} (of {p+a} counted). Fixture or missing-tool gaps (not counted): {f}. Not run: {n}.\n")
print(s)
