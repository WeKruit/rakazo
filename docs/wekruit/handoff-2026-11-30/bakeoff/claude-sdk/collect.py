import json,glob,os,re,sys
sys.path.insert(0,'')
files=sorted(glob.glob('/tmp/claude-0/sdk-proto-run/play-claude-agent-sdk-*.json'),key=os.path.getmtime)
latest={}
for f in files:
    d=json.load(open(f)); latest[d['journey']]=(f,d)
rows=[]
cost=0;search=0;cold=[];first=[];rss=[]
for j,(f,d) in sorted(latest.items()):
    v=d.get('verdict','')
    try: v=json.loads(v[v.index('{'):v.rindex('}')+1])
    except Exception: v={'pass':None,'rootCauseIfFail':'judge output unreadable'}
    cost+=d.get('agentCostUsd') or 0; search+=d.get('searchRuns') or 0
    if d.get('coldStartMs'): cold.append(d['coldStartMs'])
    for t in d.get('turns',[]):
        if t.get('firstTextMs') and t.get('from','').strip() and not t['from'].startswith('['): first.append(t['firstTextMs'])
    if d.get('peakChildRssKb'): rss.append(d['peakChildRssKb'])
    rows.append((j,'PASS' if v.get('pass') else 'FAIL',(v.get('rootCauseIfFail') or '').replace('|','/').replace('\n',' ')[:260]))
def med(x): x=sorted(x); return x[len(x)//2] if x else None
def p90(x): x=sorted(x); return x[int(len(x)*0.9)] if x else None
print(json.dumps({'n':len(rows),'pass':sum(r[1]=='PASS' for r in rows),'cost':round(cost,2),'searchRuns':search,'exaUsd':round(search*0.025,2),'coldMedMs':med(cold),'firstReplyMedMs':med(first),'firstReplyP90Ms':p90(first),'rssMedMB':(med(rss) or 0)//1024,'rssMaxMB':(max(rss) if rss else 0)//1024}))
for r in rows: print('|'.join(r))
