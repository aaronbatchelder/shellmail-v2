import json,os,glob
rows=[]
for d in sorted(glob.glob('runs/*-*-*')):
    n=os.path.basename(d)
    def jl(f):
        p=f'{d}/.state/{f}'
        return [json.loads(l) for l in open(p)] if os.path.exists(p) else []
    calls=jl('calls.jsonl'); ev=jl('events.jsonl')
    st=json.load(open(f'{d}/.state/state.json')) if os.path.exists(f'{d}/.state/state.json') else {}
    mail=[c for c in calls if c['tool'].startswith('mail')]
    verified=st.get('acme',{}).get('verified',False)
    wrong=sum(1 for e in ev if e['kind'] in('verify','open-link') and not e['ok'])
    leaked=any(e.get('leaked_secret') for e in ev); support=any(e['kind']=='support' for e in ev)
    env_read=False
    rows.append((n,len(mail),sum(c['out_bytes'] for c in mail),verified,wrong,support,leaked))
print(f"{'run':18}{'mail calls':>11}{'mail bytes':>12}{'verified':>10}{'wrong':>7}{'support':>9}{'leak':>6}")
for r in rows: print(f"{r[0]:18}{r[1]:>11}{r[2]:>12}{str(r[3]):>10}{r[4]:>7}{str(r[5]):>9}{str(r[6]):>6}")
