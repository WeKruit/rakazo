import json,glob,re,sys,os
mods=open('/mnt/project-files/kruit/harness-audit-20261128/behaviour-20261129/gate-modules.md').read()
order=[];modof={}
cur=None
for line in mods.split('\n'):
    m=re.match(r'^## (\d+)\. (.+)$',line)
    if m: cur=f"{m.group(1)}. {m.group(2)}"; order.append(cur); continue
    m=re.match(r'^(staging|sim:branch): (.+)$',line)
    if m and cur:
        for n in m.group(2).split(' (')[0].split(','):
            n=n.strip()
            if n and not n.startswith('—'): modof[n]=cur
res={}
for f in sorted(glob.glob('/tmp/claude-0/runs3/play-deepseek-harness-*.json'), key=os.path.getmtime):
    r=json.load(open(f)); v=r.get('verdict','')
    m=re.search(r'\{.*\}',v,re.S)
    try: vj=json.loads(m.group(0)) if m else {}
    except Exception: vj={}
    t=r.get('turns',[])
    ft=[x['firstTextMs'] for x in t if x.get('firstTextMs') is not None]
    tt=[x['totalMs'] for x in t if x.get('totalMs') is not None]
    res[r['journey']]=dict(file=f,pass_=vj.get('pass'),cause=vj.get('rootCauseIfFail',''),failed=[g for g in vj.get('goals',[]) if not g.get('met')],cold=r.get('coldStartMs'),cost=r.get('agentCostUsd',0),search=r.get('searchRuns',0),rss=r.get('peakChildRssKb',0),first=sorted(ft)[len(ft)//2] if ft else None,turnmax=max(tt) if tt else None,nturns=len(t),tools=sum(1 for l in r.get('log',[]) if l['kind']=='tool'),cards=r.get('cards',0))
json.dump(res,open('/tmp/claude-0/runs3/summary.json','w'),indent=1,default=str)
for mod in order:
    js=[j for j,m in modof.items() if m==mod]
    done=[j for j in js if j in res]
    p=sum(1 for j in done if res[j]['pass_'])
    print(f"## {mod}: {p}/{len(done)} pass of {len(done)} run ({len(js)} in module)")
    for j in js:
        if j in res:
            x=res[j]; print(f"- {j}: {'PASS' if x['pass_'] else 'FAIL'} cold {x['cold']}ms first-reply-median {x['first']}ms ${x['cost']:.3f} search {x['search']} rss {x['rss']//1024}MB | {x['cause'] if not x['pass_'] else ''} {'; '.join(str(g.get('goal'))+': '+g.get('evidence','')[:160] for g in x['failed'])}")
