// wf.mjs kind folder siteUrl frontendUrl ftpDir backendUrl -> writes the project that would be pushed
import fs from 'fs'; import path from 'path';
const A=path.resolve(import.meta.dirname,'../..'); const im=(f)=>import(A+'/src/lib/'+f);
const [kind,src,siteUrl,frontendUrl,ftpDir,out,backend]=process.argv.slice(2);
const {filesToPush}=await im('files.js'), d=await im('detect.js'), w=await im('workflow.js');
const list=[]; const walk=(p)=>{for(const e of fs.readdirSync(path.join(src,p),{withFileTypes:true})){ if(['node_modules','vendor','.git'].includes(e.name))continue; const r=p?p+'/'+e.name:e.name; if(e.isDirectory())walk(r); else list.push({path:r,read:async()=>new Blob([fs.readFileSync(path.join(src,r))])})}}; walk('');
const p=kind==='frontend'?await d.detectFrontend(list):await d.detectBackend(list);
console.error(p.label,p.phpMin??'',JSON.stringify(p.urls??''),p.npmBuild??'');
const {files}=await filesToPush(list);
fs.rmSync(out,{recursive:true,force:true});
for(const f of files){const t=path.join(out,f.path);fs.mkdirSync(path.dirname(t),{recursive:true});fs.writeFileSync(t,Buffer.from(await (await f.read()).arrayBuffer()))}
fs.mkdirSync(out+'/.github/workflows',{recursive:true});fs.mkdirSync(out+'/.github/deploy',{recursive:true});
for(const f of ['deploy.sh','server.php','paths.mjs'])fs.copyFileSync(A+'/src/pipeline/'+f,out+'/.github/deploy/'+f);
fs.writeFileSync(out+'/.github/workflows/deploy.yml',w.makeWorkflow(p,{siteUrl,frontendUrl,ftpDir,migrate:true,backendUrl:kind==='frontend'?backend:'',replace:(p.urls??[]).filter(u=>u.change).map(u=>[u.url,backend])}));
fs.writeFileSync(out+'/../'+kind+'.build.json',JSON.stringify(d.buildEnv(p.env&&typeof p.env==='object'?p.env:{},backend)));
