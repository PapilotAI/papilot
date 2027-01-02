import type { FastifyInstance, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppOptions } from '../app.ts';
import type { Library } from '../library.ts';
import { ReviewSnapshots } from '../review-snapshot.ts';
import { kinds, templates, type Template, type Kind } from '../../knowledge.ts';
import { Knowledge, hash, requireValue, write, type SourceIdentity } from './shelf.ts';
import { pdfMarkdown, docxMarkdown, texMarkdown, zoteroNotesMarkdown } from './convert.ts';
import { obsidianMarkdown, obsidianFingerprint, vaultChanges, zoteroChanges, type SourceChange } from './sources.ts';
import { readVault } from './obsidian.ts';

export function registerKnowledge(app:FastifyInstance,{store,workspace,manuscripts,obsidianCommand}:AppOptions,papers:()=>Library,local:(r:FastifyRequest)=>boolean) {
  const root=path.join(path.dirname(store.file),'knowledge');
  const reader=new ReviewSnapshots();
  let instance:Knowledge|undefined;
  const get=()=>instance??=new Knowledge(root);
  workspace.knowledgeContext=(task,text)=>{
    if(!task.document || !instance && !fs.existsSync(path.join(root,'knowledge.sqlite'))) return '';
    try { return get().context(task.projectId,task.document,text); }
    catch { return ''; } // A damaged optional index must not block editing.
  };
  workspace.knowledgeSearch=async (task,args)=>{
    if(!task.document) throw new Error('This task has no manuscript document.');
    return get().agentSearch(task.projectId,task.document,args.kind,args.query,args.source,args.limit);
  };
  app.addHook('onClose',async()=>{ workspace.knowledgeContext=undefined; workspace.knowledgeSearch=undefined; instance?.close(); await reader.stop(); });
  app.post<{Params:{id:string};Body:Record<string,any>}>('/api/projects/:id/knowledge',{
    config:{resource:{project:'id'}}, bodyLimit:64*1024*1024
  },async req=>{
    if (!local(req)) throw Object.assign(new Error('Manage knowledge on the local computer.'),{statusCode:403});
    const p=store.project(req.params.id), b=req.body, k=get();
    const task=b.task ? store.findTask(b.task):undefined;
    if(b.task) requireValue(task?.projectId===p.id && task.document,'Task document unavailable.');
    const main=task?.document??await manuscripts.document(p.id,p.path);
    requireValue(main,'Choose a root document first.');
    const doc=k.register(p.id,main);
    requireValue(b.action==='open'||b.doc===doc,'Active paper changed. Reopen the knowledge panel.');
    const kind:Kind=b.kind, ids:string[]=b.ids??[];
    const entries=()=>{requireValue(Array.isArray(ids)&&ids.length);return ids.map(id=>k.item(doc,id));};
    const extractPdf=async(data:Buffer,h:string)=>{
      const saved=k.source(h);
      if(fs.existsSync(saved)) return await fs.promises.readFile(saved,'utf8');
      requireValue(data.subarray(0,5).toString()==='%PDF-','Invalid PDF.');
      const file=path.join(path.dirname(saved),'original.pdf');
      await fs.promises.mkdir(path.dirname(saved),{recursive:true});
      await fs.promises.writeFile(file,data);
      const snap=await reader.run(file,h);
      const body=pdfMarkdown(snap.lines);
      write(file+'.json',JSON.stringify(snap.lines));
      return body;
    };
    switch(b.action) {
      case 'open': case 'refresh': break;
      case 'settings': k.configure(doc,b.settings);break;
      case 'prompt':
        requireValue(!b.personal||b.confirm===true);
        k.savePrompt(doc,b.key,b.value,!!b.personal,b.expected);break;
      case 'zotero':
        await papers().refreshLocalZotero(true);
        return (await papers().knowledgeItems()).map(({id,title,details,format})=>({id,title,details,format}));
      case 'vault': {
        if(b.path===null) { k.setConnectorDir(doc,'obsidian',null); break; }
        requireValue(typeof b.path==='string'&&b.path.trim(),'Choose an Obsidian vault folder.');
        const folder=path.resolve(b.path.trim().replace(/^~(?=$|[\\/])/,os.homedir()));
        requireValue(fs.existsSync(folder)&&fs.statSync(folder).isDirectory(),'This folder does not exist.');
        k.setConnectorDir(doc,'obsidian',fs.realpathSync(folder)); break;
      }
      case 'check': {
        const changes:SourceChange[]=[];
        const problems:('obsidian-unavailable'|'zotero-unavailable')[]=[];
        const location=k.connectorDir(doc,'obsidian');
        if(location) {
          try {
            const notes=await readVault(location,obsidianCommand);
            if(location===k.connectorDir(doc,'obsidian')) {
              for(const change of vaultChanges(notes,k.vaultSources(doc,location))) changes.push({...change,vault:location});
            } else problems.push('obsidian-unavailable');
          }
          catch { problems.push('obsidian-unavailable'); }
        }
        const tracked=k.sourcesOwned(doc,'zotero');
        if(tracked.length) {
          if(!papers().useZotero()) problems.push('zotero-unavailable');
          else {
            if(tracked.some(row=>row.externalId.startsWith('local:'))) await papers().refreshLocalZotero(true);
            const accountProblem=papers().useZotero() ? await papers().refreshZoteroAccount() : null;
            const status=papers().zoteroStatus();
            const available=!status.use ? [] : tracked.filter(row=>row.externalId.startsWith('web:')
              ? Boolean(status.account&&!accountProblem&&status.account.synced)
              : status.local.state==='ready');
            if(available.length) {
              const states=await papers().knowledgeZoteroStates([...new Set(available.map(row=>row.externalId))]);
              for(const change of zoteroChanges(states,available)) {
                const unconfirmed=change.status==='removed' && change.externalId.startsWith('local:') && !papers().canConfirmLocalRemoval(change.externalId);
                if(!papers().useZotero() || unconfirmed) {
                  if(!problems.includes('zotero-unavailable')) problems.push('zotero-unavailable');
                } else changes.push(change);
              }
            }
            if(available.length<tracked.length&&!problems.includes('zotero-unavailable')) problems.push('zotero-unavailable');
          }
        }
        changes.sort((a,c)=>a.connector.localeCompare(c.connector)||a.status.localeCompare(c.status)||a.title.localeCompare(c.title));
        return {changes,obsidian:location,problems};
      }
      case 'sync': {
        requireValue(Array.isArray(b.changes)&&b.changes.length,'Choose changes to apply.');
        const location=k.connectorDir(doc,'obsidian');
        const selected=new Map<string,{connector:'obsidian'|'zotero';externalId:string;status:string;title:string}>();
        for(const raw of b.changes) {
          const connector=raw?.connector, externalId=raw?.externalId, status=raw?.status;
          requireValue((connector==='obsidian'||connector==='zotero')&&typeof externalId==='string'&&externalId&&['added','updated','removed'].includes(status),'Invalid source change.');
          if(connector==='obsidian') requireValue(location && raw.vault===location,'This comparison is out of date. Refresh the page.');
          selected.set(`${connector}:${status}:${externalId}`,{connector,externalId,status,title:typeof raw.title==='string'?raw.title:externalId});
        }
        // Prepare every change before touching the index so a missing file or
        // failed Zotero download cannot leave earlier changes half applied.
        const operations:(()=>void)[]=[];
        const selectedObs=[...selected.values()].filter(item=>item.connector==='obsidian');
        if(selectedObs.length) {
          requireValue(location,'Choose an Obsidian vault folder first.');
          const files=new Map((await readVault(location,obsidianCommand)).map(file=>[file.path,file]));
          requireValue(location===k.connectorDir(doc,'obsidian'),'This comparison is out of date. Refresh the page.');
          const tracked=k.vaultSources(doc,location);
          const targetKinds:Kind[]=Array.isArray(b.kinds)&&b.kinds.length?b.kinds:[kind];
          if(selectedObs.some(item=>item.status==='added')) requireValue(targetKinds.length&&targetKinds.every(value=>kinds.includes(value)),'Choose a library for new notes.');
          for(const change of selectedObs) {
            const rows=tracked.filter(row=>row.externalId===change.externalId);
            if(change.status==='removed') {
              requireValue(!files.has(change.externalId),'This entry is no longer among the changes. Refresh the page.');
              operations.push(()=>{ for(const row of rows) k.markSourceMissing(row.entryId,true); });
              continue;
            }
            const file=files.get(change.externalId);
            requireValue(file,`${change.externalId} is no longer in the vault.`);
            const body=obsidianMarkdown(file.raw), h=hash(Buffer.from('.md\0'+body)), fingerprint=obsidianFingerprint(file.raw);
            if(change.status==='updated') {
              requireValue(body.trim(),'No usable text. Scans require OCR.');
              requireValue(rows.length,'This source is no longer tracked.');
              operations.push(()=>{ for(const row of rows) k.refreshEntry(doc,row.entryId,{title:file.path,body,hash:h,origin:'Obsidian',fingerprint}); });
            } else if(!rows.length) {
              operations.push(()=>{ for(const target of targetKinds) k.add(doc,target,file.path,h,body,'Obsidian',{connector:'obsidian',externalId:file.path,container:location,fingerprint}); });
            }
          }
        }
        const selectedZotero=[...selected.values()].filter(item=>item.connector==='zotero');
        if(selectedZotero.length) {
          if(selectedZotero.some(row=>row.externalId.startsWith('local:'))) {
            await papers().refreshLocalZotero(true);
            requireValue(papers().useZotero()&&papers().zoteroStatus().local.state==='ready','Refresh Zotero.');
          }
          const tracked=k.sourcesOwned(doc,'zotero');
          const states=await papers().knowledgeZoteroStates([...new Set(selectedZotero.map(item=>item.externalId))]);
          const stateMap=new Map(states.map(state=>[state.externalId,state]));
          for(const change of selectedZotero) {
            const rows=tracked.filter(row=>row.externalId===change.externalId);
            if(!rows.length) continue;
            if(change.status==='removed') {
              requireValue(!stateMap.has(change.externalId),'Refresh Zotero.');
              if(change.externalId.startsWith('local:')) requireValue(papers().canConfirmLocalRemoval(change.externalId),'Refresh Zotero.');
              operations.push(()=>{ for(const row of rows) k.markSourceMissing(row.entryId,true); }); continue;
            }
            const state=stateMap.get(change.externalId);
            requireValue(state,`${change.title} is no longer available in Zotero.`);
            const source=await papers().knowledgeZoteroSource(state.id);
            if(source.format==='notes') {
              const body=zoteroNotesMarkdown(source.title,source.annotations??[],source.notes??[]);
              requireValue(body.trim(),'No usable text in these annotations and notes.');
              const h=hash(Buffer.from('.md\0'+body));
              operations.push(()=>{ for(const row of rows) k.refreshEntry(doc,row.entryId,{title:source.title,body,hash:h,origin:'Zotero',fingerprint:source.fingerprint}); });
            } else {
              requireValue(source.file,'PDF unavailable.');
              const data=await fs.promises.readFile(source.file);
              const h=hash(Buffer.concat([Buffer.from('.pdf\0'),data]));
              const body=await extractPdf(data,h);
              operations.push(()=>{ for(const row of rows) k.refreshEntry(doc,row.entryId,{title:source.title,body,hash:h,origin:'Zotero',fingerprint:source.fingerprint}); });
            }
          }
        }
        if(selectedObs.length) requireValue(location===k.connectorDir(doc,'obsidian'),'This comparison is out of date. Refresh the page.');
        if(selectedZotero.length) requireValue(papers().useZotero(),'Refresh Zotero.');
        for(const operation of operations) operation();
        break;
      }
      case 'import': {
        const scope:Kind[]=b.kinds;
        requireValue(Array.isArray(scope)&&scope.length&&scope.every(x=>kinds.includes(x)));
        let title:string,bType:string,h:string,body:string,source:SourceIdentity|undefined,data:Buffer|undefined;
        if(b.zotero) {
          await papers().refreshLocalZotero();
          const zot=await papers().knowledgeZoteroSource(b.zotero);
          title=zot.title;
          if(zot.format==='notes') {
            body=zoteroNotesMarkdown(zot.title,zot.annotations??[],zot.notes??[]);
            requireValue(body.trim(),'No usable text in these annotations and notes.');
            bType='.md'; h=hash(Buffer.from('.md\0'+body));
          } else {
            requireValue(zot.file,'PDF unavailable.');
            data=await fs.promises.readFile(zot.file);
            bType='.pdf'; h=hash(Buffer.concat([Buffer.from('.pdf\0'),data]));
            body=await extractPdf(data,h);
          }
          source={connector:'zotero',externalId:zot.externalId,fingerprint:zot.fingerprint};
        } else {
          title=b.name;
          requireValue(typeof title==='string'&&title.trim(),'Invalid file name.');
          bType=path.extname(title).toLowerCase();
          data=Buffer.from(b.data??'','base64');
          const files=new Map<string,string>();
          if(bType==='.tex') {
            for(const entry of b.includes??[]) {
              requireValue(typeof entry.path==='string'&&typeof entry.body==='string');
              files.set(entry.path,entry.body);
            }
            files.set(title,data.toString());
          }
          if(b.vault && bType==='.md') {
            const raw=data.toString(), bodyText=obsidianMarkdown(raw);
            h=hash(Buffer.from('.md\0'+bodyText)); body=bodyText;
            const parts=title.replaceAll('\\','/').split('/');
            const rel=parts.length>1?parts.slice(1).join('/'):title;
            // A directory upload has no trusted path. Even identical templates
            // in two vaults must not link a shared copy to future syncs.
            source={connector:'obsidian',externalId:rel,container:null,fingerprint:obsidianFingerprint(raw)};
          } else {
            h=hash(bType==='.tex'?JSON.stringify([title,[...files]]):Buffer.concat([Buffer.from(bType+'\0'),data]));
            if(bType==='.pdf') body=await extractPdf(data,h);
            else if(bType==='.docx') body=await docxMarkdown(data);
            else if(bType==='.tex') body=texMarkdown(title,files);
            else {requireValue(['.md','.markdown','.txt','.bib'].includes(bType),'Unsupported file.');body=data.toString();}
            if(!body.trim()) requireValue(false,'No usable text. Scans require OCR.');
          }
        }
        for(const key of scope) k.add(doc,key,title,h,body,b.zotero?'Zotero':b.vault?'Obsidian':'Local',source);
        break;
      }
      case 'detail':return k.detail(doc,b.id);
      case 'pin':
        k.setPin(doc,b.id,b.scope,b.body,!!b.on,!!b.once);break;
      case 'search':requireValue(kinds.includes(kind));return k.search(doc,kind,b.query,true);
      case 'edit': {
        requireValue(k.detail(doc,b.id).analysis===b.expected,'Analysis changed. Reload first.');
        k.edit(doc,b.id,b.value);break;
      }
      case 'toggle':for(const i of entries())k.db.prepare('UPDATE access SET enabled=? WHERE doc=? AND id=?').run(+!!b.enabled,doc,i.id);break;
      case 'remove': {
        const selected=entries();
        k.db.exec('BEGIN');
        try {
          for(const i of selected) k.detach(doc,i.id);
          k.db.exec('COMMIT');
        } catch(e) { k.db.exec('ROLLBACK'); throw e; }
        break;
      }
      case 'share':
        for(const i of entries()) k.grant(doc,i.id,b.target,!!b.allow);break;
      case 'estimate': {
        const selected=entries();
        requireValue(kinds.includes(kind)&&selected.every(x=>x.kind===kind && x.owner===doc));
        const prompt=k.prompt(doc,(kind+'-learn') as Template).effective;
        return k.estimate(doc,ids,kind,b.depth,prompt,b.relearn===true);
      }
      case 'learn': {
        requireValue(b.confirm===true && kinds.includes(kind));
        if(!b.resume) requireValue(b.version===hash(k.prompt(doc,(kind+'-learn') as Template).effective),'Prompt changed. Reopen before saving.');
        if(!b.resume) requireValue(entries().every(i=>!i.learned||i.stale||b.relearn===true),'Already analyzed. Select relearn explicitly.');
        void k.start(doc,ids,kind,b.depth,async(instructions,prompt,signal)=>workspace.quickReply({
          instructions,prompt,signal,projectId:p.id,what:'Analyze selected writing samples'
        }),b.resume,{relearn:b.relearn===true});
        break;
      }
      case 'pause':case 'cancel':k.control(doc,b.id,b.action==='pause'?'paused':'cancelled');break;
      default:requireValue(false);
    }
    const prompts=Object.fromEntries((Object.keys(templates) as Template[]).map(key=>[key,k.prompt(doc,key,true)]));
    const targets=k.db.prepare('SELECT * FROM docs WHERE doc<>?').all(doc).flatMap(r=>{
      const target=store.findProject(String(r.project));
      return target?[{id:r.doc,name:target.name+' / '+r.main}]:[];
    });
    const grants=k.db.prepare('SELECT a.id,a.doc AS target FROM access a JOIN entries e ON e.id=a.id WHERE e.owner=? AND a.doc<>?').all(doc,doc);
    return {doc,main,settings:k.settings(doc),materials:k.list(doc),usage:k.usage.get(doc),prompts,targets,grants,obsidian:k.connectorDir(doc,'obsidian'),
      jobs:k.jobs(doc).map(({id,status,total,done,error,kind})=>({id,status,total,done,error,kind}))};
  });
  return (project:string,from:string,to?:string)=>{
    if(!instance && !fs.existsSync(path.join(root,'knowledge.sqlite')))return;
    try {get().move(project,from,to);}
    catch { console.warn('Could not update writing library path.'); }
  };
}
