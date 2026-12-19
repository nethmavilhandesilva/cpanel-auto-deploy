# runs the "run:" steps of the workflow like GitHub does
import yaml,sys,os,re,subprocess,json,time
proj,secf=sys.argv[1:3]; sec=json.load(open(secf)); w=yaml.safe_load(open(proj+'/.github/workflows/deploy.yml'))
st={}
def status(n,v):
    st[n]=v; json.dump(st,open(proj+'.status','w'))
notes=[]
tmp=os.path.abspath(proj)+'.tmp'; os.makedirs(tmp,exist_ok=True); outs={}; failed=False
def ex(v):
    v=str(v)
    v=re.sub(r'\$\{\{ secrets\.(\w+) \}\}',lambda m:sec.get(m[1],''),v)
    return re.sub(r'\$\{\{ steps\.server\.outputs\.(\w+) \}\}',lambda m:outs.get(m[1],''),v)
for s in w['jobs']['deploy']['steps']:
    if 'run' not in s: continue
    c=s.get('if','')
    if failed and c!='always()': status(s['name'],'skipped'); continue
    if 'blocked' in c and not ((outs.get('blocked')=='true')==("== 'true'" in c)): status(s['name'],'skipped'); continue
    status(s['name'],'run'); o=tmp+'/out'; open(o,'w').close()
    env={**os.environ,**{k:ex(v) for k,v in w['env'].items()},**{k:ex(v) for k,v in s.get('env',{}).items()},'RUNNER_TEMP':tmp,'GITHUB_OUTPUT':o}
    if os.environ.get('BLOCK') and s['name']!='Check the website': env['SITE_URL']='http://127.0.0.1:8099/api/.blocked'
    t=time.time(); r=subprocess.run(['bash','-e','-c',ex(s['run'])],cwd=proj,env=env,capture_output=True,text=True)
    print(('OK  ' if r.returncode==0 else 'FAIL'),s['name'],round(time.time()-t,1)); txt=r.stdout+r.stderr
    for l in txt.splitlines():
        if l.startswith('::') or s['name'] in os.environ.get('V','').split(','): print('    ',l[:600])
    status(s['name'],'success' if r.returncode==0 else 'failure')
    notes+=[l for l in txt.splitlines() if l.startswith('::')]; json.dump(notes,open(proj+'.notes','w'))
    if r.returncode: failed=True; print(txt[-600:])
    for l in open(o): k,v=l.strip().split('=',1); outs[k]=v

status('_end','failure' if failed else 'success')
