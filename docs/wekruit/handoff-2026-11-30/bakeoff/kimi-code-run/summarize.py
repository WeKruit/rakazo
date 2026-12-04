import json,glob,re,sys,statistics as st
root=sys.argv[1]
mods=[l.rstrip('\n').split('\t') for l in open(f'{root}/modules.tsv')]
res={}
for f in glob.glob(f'{root}/play-kimi-code-*.json'):
    r=json.load(open(f))
    try: v=json.loads(re.search(r'\{.*\}',r['verdict'],re.S).group(0))
    except Exception: v={'pass':None,'rootCauseIfFail':'judge output unreadable'}
    res[r['journey']]=(r,v)
done={l.split()[0]:l for l in open(f'{root}/done.txt')} if glob.glob(f'{root}/done.txt') else {}
out=[]; tot={'pass':0,'fail':0,'notrun':0}
allturns=[];cold=[];cost=0;rss=[];tools=0;toolerr=0
for title in dict.fromkeys(m[0] for m in mods):
    rows=[m for m in mods if m[0]==title]
    out.append(f'\n### {title}\n\n| Journey | Result | Goals met | Root cause if failed | Cost $ | Turns (first reply / total, s) |\n|---|---|---|---|---|---|')
    for _,j,paid in rows:
        if j in res:
            r,v=res[j]; g=v.get('goals',[]); met=sum(1 for x in g if x.get('met'))
            ok='pass' if v.get('pass') else 'fail'; tot[ok]+=1
            ts=[t for t in r['turns'] if t.get('totalMs')]
            allturns+=ts; cold.append(r.get('coldStartMs') or 0); cost+=r['agentCostUsd']; rss.append(r['peakChildRssKb'])
            for l in r['log']:
                if l['kind']=='tool': tools+=1
            fr=st.median([t['firstTextMs'] for t in ts if t.get('firstTextMs')] or [0])/1000; tt=st.median([t['totalMs'] for t in ts] or [0])/1000
            rc='' if ok=='pass' else str(v.get('rootCauseIfFail','')).replace('|','/')[:220]
            out.append(f'| {j} | {ok} | {met}/{len(g)} | {rc} | {r["agentCostUsd"]:.3f} | {fr:.1f} / {tt:.1f} |')
        else:
            tot['notrun']+=1
            why='crashed: '+done[j].split()[1] if j in done else ('waiting for paid-search approval' if paid=='paid' else 'running or queued')
            out.append(f'| {j} | not run | | {why} | | |')
hdr=f"Passed {tot['pass']}, failed {tot['fail']}, not run {tot['notrun']} (of {len(mods)}).\n\nAcross played journeys: median cold start {st.median(cold or [0]):.0f} ms; median first reply {st.median([t['firstTextMs'] for t in allturns if t.get('firstTextMs')] or [0])/1000:.1f} s; median turn {st.median([t['totalMs'] for t in allturns] or [0])/1000:.1f} s; p90 turn {sorted([t['totalMs'] for t in allturns] or [0])[int(0.9*len(allturns or [0]))]/1000:.1f} s; agent cost ${cost:.2f} total; peak child RSS median {st.median(rss or [0])/1024:.0f} MB (kimi acp + the Claude sim processes); tool calls {tools}."
print(hdr+'\n'+'\n'.join(out))
