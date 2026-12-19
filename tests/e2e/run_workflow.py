# runs the "run:" steps of the workflow like GitHub does
import yaml,sys,os,re,subprocess,json,time
proj,secf=sys.argv[1:3]; sec=json.load(open(secf)); w=yaml.safe_load(open(proj+'/.github/workflows/deploy.yml'))
tmp=os.path.abspath(proj)+'.tmp'; os.makedirs(tmp,exist_ok=True); outs={}; failed=False
def ex(v):
    v=str(v)
    v=re.sub(r'\$\{\{ secrets\.(\w+) \}\}',lambda m:sec.get(m[1],''),v)
    return re.sub(r'\$\{\{ steps\.server\.outputs\.(\w+) \}\}',lambda m:outs.get(m[1],''),v)
for s in w['jobs']['deploy']['steps']:
    if 'run' not in s: continue
    c=s.get('if','')
    if failed and c!='always()': continue
    if 'blocked' in c and not ((outs.get('blocked')=='true')==("== 'true'" in c)): continue
    o=tmp+'/out'; open(o,'w').close()
    env={**os.environ,**{k:ex(v) for k,v in w['env'].items()},**{k:ex(v) for k,v in s.get('env',{}).items()},'RUNNER_TEMP':tmp,'GITHUB_OUTPUT':o}
    t=time.time(); r=subprocess.run(['bash','-e','-c',ex(s['run'])],cwd=proj,env=env,capture_output=True,text=True)
    print(('OK  ' if r.returncode==0 else 'FAIL'),s['name'],round(time.time()-t,1)); txt=r.stdout+r.stderr
    for l in txt.splitlines():
        if l.startswith('::') or s['name'] in os.environ.get('V','').split(','): print('    ',l[:600])
    if r.returncode: failed=True; print(txt[-600:])
    for l in open(o): k,v=l.strip().split('=',1); outs[k]=v
