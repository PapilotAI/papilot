import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { estimateTokens, kinds, templates, type Kind, type Shelf, type Template } from '../knowledge.ts';
import type { ConversationApi } from './conversation.tsx';
import { Icon } from './icons.tsx';
import { FolderField } from './folder-browser.tsx';
import { t } from './i18n.ts';
import './knowledge.css';

const label = (kind: Kind)=>kind==='domain'?t('Domain knowledge'):t('Writing style');
const saveFile=(name:string,value:string)=>{
  const a=document.createElement('a');
  a.download=name; a.href=URL.createObjectURL(new Blob([value],{type:'text/markdown'})); a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};
type Props={api:ConversationApi; project:string; task?:string};
export function KnowledgeNav(props:Props) {
  const [selected,select]=useState<Kind>();
  return <details className="knowledge-nav">
    <summary className="nav-link" title={t('Knowledge base')}>
      <Icon name="database" size={16}/><span className="nav-label">{t('Knowledge base')}</span>
      <span className="nav-meta"><Icon name="chevronRight" size={14}/></span>
    </summary>
    {(['style','domain'] as const).map(kind=>
      <button key={kind} type="button" className="nav-link" aria-label={label(kind)} title={label(kind)}
        aria-haspopup="dialog" onClick={()=>select(kind)}>
        <Icon name={kind==='style'?'penLine':'book'} size={16}/>
        <span className="nav-label">{label(kind)}</span>
      </button>)}
    {selected&&createPortal(<Panel key={props.project+props.task} {...props} initial={selected} close={()=>select(undefined)}/>,document.body)}
  </details>;
}
type Send=(action:string,data?:Record<string,unknown>)=>Promise<any>;
function Panel({api,project,task,initial,close}:Props&{initial:Kind;close:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null), title=useId(), rev=useRef(0);
  const [s,set]=useState<Shelf>(),[error,fail]=useState(''),[busy,pending]=useState(false);
  const [kind,tab]=useState<Kind>(initial);
  const send:Send=async(action,data)=>{
    const ticket=++rev.current;
    if(action!=='refresh') {pending(true);fail('');}
    try {
      const result=await api('/projects/'+project+'/knowledge',{action,doc:s?.doc,task,...data});
      if(ticket===rev.current && result.doc) set(result);
      return result;
    }catch(e){fail((e as Error).message);}
    finally { if(action!=='refresh')pending(false); }
  };
  useEffect(()=>{ref.current!.showModal();void send('open');},[]);
  useEffect(()=>{
    if(!busy && s?.jobs.some(j=>j.status==='running')){
      const timer=setTimeout(()=>void send('refresh'),2200);
      return ()=>clearTimeout(timer);
    }
  },[s,busy]);
  return <dialog ref={ref} className="knowledge" aria-labelledby={title} onClose={close} onKeyDown={e=>e.stopPropagation()}>
    <header><h2 id={title}>{t('Writing libraries')}</h2><span>{s?.main}</span>
      <button type="button" className="icon-button" title={t('Close')} aria-label={t('Close')} onClick={()=>ref.current?.close()}>×</button>
    </header>
    {error&&<p role="alert">{error}</p>}
    {!s&&!error&&<p role="status">{t('Loading…')}</p>}
    {s&&<fieldset disabled={busy}>
      <div className="kn-row">
        {kinds.map(key=><label key={key}>{label(key)} <select value={s.settings[key]} onChange={e=>void send('settings',{settings:{...s.settings,[key]:e.target.value}})}>
          <option value="off">{t('Off')}</option><option value="manual">{t('Manual only')}</option><option value="auto">{t('On demand')}</option>
        </select></label>)}
      </div>
      <p>{t('Use @domain or @style in chat. Turning a library off does not erase previous messages.')}</p>
      {s.usage&&<p>{t('Last request')} · ≈ {s.usage.tokens} tokens · {s.usage.sources.join(', ')}</p>}
      <div className="kn-row">{kinds.map(k=><button key={k} className="button secondary compact" type="button" aria-pressed={kind===k}
        onClick={()=>tab(k)}>{label(k)} ({s.materials.filter(m=>m.kind===k).length})</button>)}</div>
      {kind&&<Collection key={kind} {...{s,kind,send,fail,api}}/>}
    </fieldset>}
    {busy&&<p role="status">{t('Working…')}</p>}
  </dialog>;
}

function Prompts({kind,s,send}:{kind:Kind;s:Shelf;send:Send}) {
  const [learn,phase]=useState(true),[personal,scope]=useState(false);
  const key:Template=learn?kind==='domain'?'domain-learn':'style-learn':kind==='domain'?'domain-apply':'style-apply';
  const config=s.prompts[key],current=personal?config.personal:config.local;
  const fallback=(!personal&&config.personal)||templates[key];
  const [draft,set]=useState<string>();
  const text=draft??(current||fallback);
  async function save(value:string) {
    if(personal&&!confirm(t('Change the default for all papers without an override?')))return;
    if(await send('prompt',{key,personal,expected:current,value,confirm:personal}))set(undefined);
  }
  return <details><summary>{t('Edit prompts')}</summary>
    <div className="kn-row">
      <select aria-label={t('Prompt type')} value={learn?'learn':'apply'} onChange={e=>{phase(e.target.value==='learn');set(undefined);}}>
        <option value="learn">{t('Learning prompt')}</option><option value="apply">{t('Application prompt')}</option>
      </select>
      <label><input type="checkbox" checked={personal} onChange={e=>{scope(e.target.checked);set(undefined);}}/> {t('Personal default')}</label>
      <select aria-label={t('History')} value="" onChange={e=>set(e.target.value)}><option value="" disabled>{t('History')}</option>
        {(personal?config.personalHistory:config.history).map((v,i)=><option key={i} value={v}>{i+1} · {v.slice(0,48)}</option>)}</select>
    </div>
    <textarea aria-label={key} value={text} onChange={e=>set(e.target.value)}/>
    <div className="kn-row">
      <small>{key}.md · ≈ {estimateTokens(text)} tokens</small>
      <button className="button primary compact" onClick={()=>void save(text)}>{t('Save')}</button>
      <button className="button secondary compact" onClick={()=>void save('')}>{t('Reset')}</button>
      <button className="button secondary compact" onClick={()=>saveFile(key+'.md',text)}>{t('Export')}</button>
      <label>{t('Import')} <input type="file" accept=".md" onChange={async e=>{const f=e.target.files?.[0];if(f)set(await f.text());}}/></label>
    </div>
    <details><summary>{t('Active prompt for this paper')}</summary><pre>{config.effective}</pre></details>
  </details>;
}
function encoded(file:File) {
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(file);
  });
}
type Choice={id:string;title:string;details:string;format?:'pdf'|'notes';file?:File};
type SourceChange={connector:'obsidian'|'zotero';externalId:string;title:string;status:'added'|'updated'|'removed';entries:{id:string;kind:string}[]};
type SourceProblem='obsidian-unavailable'|'zotero-unavailable';
const changeKey=(change:SourceChange)=>`${change.connector}|${change.status}|${change.externalId}`;
const statusLabel=(status:SourceChange['status'])=>status==='added'?t('Added'):status==='updated'?t('Modified'):t('Removed');
const problemLabel=(problem:SourceProblem)=>problem==='obsidian-unavailable'?t('The Obsidian vault folder could not be read.'):t('Zotero is currently unavailable, so its sources were not checked.');
function Collection({s,kind,send,fail,api}:{s:Shelf;kind:Kind;send:Send;fail:(v:string)=>void;api:ConversationApi}) {
  const rows=s.materials.filter(m=>m.kind===kind);
  const [ids,pick]=useState<string[]>([]),[target,share]=useState(''),[both,dual]=useState(false),[deep,depth]=useState(false);
  const [options,browse]=useState<Choice[]>([]),[filter,find]=useState(''),[chosen,choose]=useState<string[]>([]);
  const [detail,show]=useState<{id:string;analysis:string;source:string;info?:{model:string;version:string};passages?:{scope:string;body:string}[];pins?:{scope:string;body:string;once?:number}[]}>();
  const [vault,setVault]=useState(s.obsidian??''),[checking,setChecking]=useState(false);
  const [updates,setUpdates]=useState<{changes:SourceChange[];problems?:SourceProblem[]}|null>(null),[pickedChanges,chooseChanges]=useState<string[]>([]);
  const vaultHelp=useId();
  const [body,setBody]=useState(''),[q,query]=useState(''),[results,hits]=useState<{id:string;title:string;body:string}[]>([]);
  const selected=rows.filter(m=>ids.includes(m.id));
  const owned=selected.every(i=>i.owner===s.doc);
  const add=(data:Record<string,unknown>)=>send('import',{...data,kinds:both?kinds:[kind]});
  async function upload(files:File[],vault=false) {
    try {
      const tex=files.filter(f=>/\.tex$/i.test(f.name));
      const includes=await Promise.all(tex.map(async f=>({path:f.webkitRelativePath||f.name,body:await f.text()})));
      const roots=includes.filter(f=>/\\documentclass\b/.test(f.body));
      for(const f of files){
        const name=f.webkitRelativePath||f.name;
        if(roots.length&&tex.includes(f)&&!roots.some(r=>r.path===name))continue;
        if(!await add({name,data:await encoded(f),includes:tex.includes(f)?includes:[],vault}))break;
      }
    }catch(e){fail(String(e));}
  }
  function toggle(list:string[],id:string){return list.includes(id)?list.filter(x=>x!==id):[...list,id];}
  async function open(id:string) {
    const d=await send('detail',{id});
    if(d){show({id,...d});setBody(d.analysis);}
  }
  async function learn(relearn:boolean) {
    const use=selected.filter(i=>relearn||!i.learned||i.stale).map(i=>i.id);
    if(!use.length)return;
    const estimate=await send('estimate',{kind,ids:use,depth:deep?'deep':'standard',relearn});
    if(estimate&&confirm(t('Send selected text to your configured quick model? Usage may incur charges.')+'\n'+estimate.calls+' × API · ≈ '+estimate.tokens+' input tokens'+(estimate.cached?'\n'+estimate.cached+' '+t('cached chunks'):'')+'\n'+(relearn?t('Reanalyze selected sources'):'')))
      await send('learn',{kind,ids:use,relearn,version:estimate.version,depth:deep?'deep':'standard',confirm:true});
  }
  async function saveVault(path:string|null) {
    if(await send('vault',{path})) { setUpdates(null); chooseChanges([]); }
  }
  async function checkUpdates() {
    setChecking(true);
    try {
      const result=await send('check');
      if(result) { setUpdates(result); chooseChanges(result.changes.filter((change:SourceChange)=>change.status!=='added').map(changeKey)); }
    } finally { setChecking(false); }
  }
  const visible=options.filter(o=>(o.title+' '+o.details).toLowerCase().includes(filter.toLowerCase()));
  return <>
    <Prompts {...{kind,s,send}}/>
    <details open={!rows.length}>
      <summary>{t('Add sources')}</summary>
      <div className="kn-row">
        <label><input type="checkbox" checked={both} onChange={e=>dual(e.target.checked)}/> {t('Add to both libraries')}</label>
        <button className="button secondary compact" onClick={async()=>{const r=await send('zotero');if(r){browse(r);choose([]);if(!r.length)fail(t('No PDFs. Check Zotero in Settings → Library.'));}}}>Zotero</button>
      </div>
      <div className="kn-row">
        <label>{t('Local files')} <input type="file" multiple accept=".pdf,.tex,.docx,.md,.txt,.bib" onChange={e=>{void upload(Array.from(e.target.files??[]));e.target.value='';}}/></label>
        <label>Obsidian <input type="file" multiple {...{webkitdirectory:''}} onChange={e=>{
          const notes=Array.from(e.target.files??[]).filter(f=>/\.md$/i.test(f.name)&&!/(^|\/)(\.obsidian|\.git|\.trash|node_modules)\//.test(f.webkitRelativePath));
          browse(notes.map(file=>({id:file.webkitRelativePath,title:file.webkitRelativePath,file,details:''})));choose([]);e.target.value='';
        }}/></label>
      </div>
      <details>
        <summary>{t('Obsidian vault folder')}</summary>
        <div className="kn-row">
          <FolderField id={vaultHelp+'-field'} api={api} label={t('Vault folder')} value={vault} onChange={setVault} title={t('Obsidian vault folder')} action={t('Use folder')}
            onPicked={path=>{setVault(path);void saveVault(path);}} onError={fail} disabled={checking} describedBy={vaultHelp}>
            <button type="button" className="button secondary compact" disabled={checking||!vault.trim()} onClick={()=>void saveVault(vault.trim())}>{t('Use')}</button>
            {s.obsidian&&<button type="button" className="button ghost compact" disabled={checking} onClick={()=>{setVault('');void saveVault(null);}}>{t('Clear')}</button>}
          </FolderField>
        </div>
        <p id={vaultHelp}><small>{s.obsidian?s.obsidian:t('Choose a vault folder on this computer to check notes for changes.')}</small></p>
        <div className="kn-row">
          <button type="button" className="button secondary compact" disabled={checking} onClick={()=>void checkUpdates()}>{t('Check updates')}</button>
          <small>{t('Imported notes and Zotero sources are compared before anything changes.')}</small>
        </div>
        {updates&&<div className="kn-sync">
          <div className="kn-row"><strong>{t('Source changes')}</strong>
            <button type="button" className="button ghost compact" onClick={()=>{setUpdates(null);chooseChanges([]);}}>{t('Close')}</button>
          </div>
          {!!updates.problems?.length&&<p role="status">{updates.problems.map(problemLabel).join(' ')}</p>}
          {!updates.changes.length?<p>{t('No source changes.')}</p>:<>
            <div className="kn-list">{updates.changes.map(change=>{
              const key=changeKey(change);
              return <label key={key}>
                <input type="checkbox" checked={pickedChanges.includes(key)} onChange={()=>chooseChanges(toggle(pickedChanges,key))}/>
                <strong>{statusLabel(change.status)}</strong> {change.title} <small>{change.connector}{change.entries.length?` · ${change.entries.length}`:''}</small>
              </label>;
            })}</div>
            <div className="kn-row">
              <button type="button" className="button primary compact" disabled={!pickedChanges.length} onClick={async()=>{
                const changes=updates.changes.filter(change=>pickedChanges.includes(changeKey(change)));
                if(await send('sync',{changes,kinds:both?kinds:[kind]})){setUpdates(null);chooseChanges([]);}
              }}>{t('Apply selected changes')} ({pickedChanges.length})</button>
              <small>{t('New notes are added to the current library; modified sources keep their notes and analysis.')}</small>
            </div>
          </>}
        </div>}
      </details>
      {!!options.length&&<>
        <input type="search" aria-label={t('Filter sources')} placeholder={t('Filter sources')} value={filter} onChange={e=>find(e.target.value)}/>
        <div className="kn-list">{visible.map(o=><label key={o.id}><input type="checkbox" checked={chosen.includes(o.id)} onChange={()=>choose(toggle(chosen,o.id))}/> {o.title} <small>{o.details}</small>{o.format&&<small> · {o.format==='notes'?t('Annotations & notes'):t('PDF')}</small>}</label>)}</div>
        <button className="button primary compact" disabled={!chosen.length} onClick={async()=>{
          for(const o of options.filter(o=>chosen.includes(o.id))) if(o.file)await upload([o.file],true);else if(!await add({zotero:o.id}))break;
          choose([]);
        }}>{t('Add selected')} ({chosen.length})</button>
      </>}
    </details>
    {!rows.length?<p>{t('No sources in this library.')}</p>:<>
      <form className="kn-row" onSubmit={async e=>{e.preventDefault();hits(await send('search',{kind,query:q})??[]);}}>
        <input type="search" value={q} onChange={e=>query(e.target.value)} placeholder={t('Search')} aria-label={t('Search')}/>
        <button className="button secondary compact">{t('Search')}</button>
      </form>
      {results.filter(r=>rows.some(i=>i.id===r.id)).map((r,i)=><details key={i}><summary>{r.title} · {r.body.slice(0,68)}</summary><pre>{r.body}</pre></details>)}
      <label><input type="checkbox" checked={selected.length===rows.length} onChange={e=>pick(e.target.checked?rows.map(r=>r.id):[])}/> {t('Select all')}</label>
      <div className="kn-list">{rows.map(m=><div className="kn-row" key={m.id}>
        <input aria-label={m.title} type="checkbox" checked={ids.includes(m.id)} onChange={()=>pick(toggle(ids,m.id))}/>
        <button className="kn-link" onClick={()=>void open(m.id)}>{m.title}</button>
        <small>{m.origin} · {m.owner!==s.doc?t('Shared'):m.edited?t('Edited'):m.learned?t('Analyzed'):t('Parsed')}</small>
        {!!m.missing&&<small className="kn-warn">{t('Source missing')}</small>}
        {!!m.stale&&<small className="kn-warn">{t('Source updated — reanalyze')}</small>}
        <button className="button secondary compact" onClick={()=>void send('toggle',{ids:[m.id],enabled:!m.enabled})}>{m.enabled?t('Disable'):t('Enable')}</button>
      </div>)}</div>
      {!!selected.length&&<div className="kn-row">
        {owned&&<>
          <label><input type="checkbox" checked={deep} onChange={e=>depth(e.target.checked)}/> {t('Deep analysis')}</label>
          <button className="button primary compact" disabled={!selected.some(i=>!i.learned||i.stale)} onClick={()=>void learn(false)}>{selected.some(i=>!i.learned)?t('Analyze new'):t('Analyze updated')}</button>
          <button className="button secondary compact" onClick={()=>void learn(true)}>{t('Reanalyze selected sources')}</button>
          <select value={target} aria-label={t('Share with')} onChange={e=>share(e.target.value)}><option value="">{t('Open libraries in another paper first')}</option>
            {s.targets.map(d=><option key={d.id} value={d.id}>{d.name}{s.grants.some(g=>g.target===d.id&&ids.includes(g.id))?' ✓':''}</option>)}</select>
          <button className="button secondary compact" disabled={!target} onClick={()=>void send('share',{ids,target,allow:true})}>{t('Share')}</button>
          <button className="button secondary compact" disabled={!target} onClick={()=>void send('share',{ids,target,allow:false})}>{t('Revoke')}</button>
        </>}
        <button className="button secondary compact" onClick={async()=>{if(confirm(t('Remove selected sources from this paper?'))&&await send('remove',{ids})){pick([]);show(undefined);hits([]);}}}>{t('Remove')}</button>
      </div>}
    </>}
    {detail&&rows.some(m=>m.id===detail.id)&&<>
      <h3>{rows.find(m=>m.id===detail.id)?.title}</h3>
      <details><summary>source.md</summary><pre>{detail.source}</pre><button className="button secondary compact" onClick={()=>saveFile('source.md',detail.source)}>{t('Export')}</button></details>
      <label>{kind==='style'?'style.md':'knowledge.md'} · {t('This paper')} {detail.info?.model} {detail.info?.version?.slice(0,8)}
        <textarea value={body} onChange={e=>setBody(e.target.value)}/></label>
      <div className="kn-row">
        <button className="button primary compact" onClick={async()=>{if(await send('edit',{id:detail.id,value:body,expected:detail.analysis}))await open(detail.id);}}>{t('Save')}</button>
        <button className="button secondary compact" onClick={()=>saveFile(kind==='style'?'style.md':'knowledge.md',body)}>{t('Export')}</button>
        <button className="button secondary compact" onClick={()=>show(undefined)}>{t('Close')}</button>
      </div>
      <details>
        <summary>{t('Pin paragraphs')}</summary>
        {!!detail.pins?.length&&<p><small>{t('Pinned passages')}: {detail.pins.length} · ≈ {detail.pins.reduce((sum,pin)=>sum+estimateTokens(pin.body),0)} tokens</small></p>}
        <div className="kn-list">
          {(detail.passages??[]).map((passage,index)=>{
            const matches=detail.pins?.filter(pin=>pin.scope===passage.scope&&pin.body===passage.body)??[];
            const persistent=matches.some(pin=>!pin.once), oneTime=matches.some(pin=>pin.once);
            const pinOnce=async(on:boolean,once=false)=>{
              if(await send('pin',{id:detail.id,scope:passage.scope,body:passage.body,on,once}))await open(detail.id);
            };
            return <div className="kn-row" key={passage.scope+':'+index}>
              <small>{passage.scope==='source'?t('Source text'):t('Analysis')}</small>
              <span className="kn-passage">{passage.body.slice(0,220)}</span>
              {persistent ? <button type="button" className="button secondary compact" onClick={()=>void pinOnce(false)}>{t('Unpin')}</button>
                : oneTime ? <>
                  <small>{t('Next request only')}</small>
                  <button type="button" className="button secondary compact" onClick={()=>void pinOnce(false)}>{t('Unpin')}</button>
                </>
                : <>
                  <button type="button" className="button ghost compact" onClick={()=>void pinOnce(true)}>{t('Pin')}</button>
                  <button type="button" className="button ghost compact" onClick={()=>void pinOnce(true,true)}>{t('Pin once')}</button>
                </>}
            </div>;
          })}
        </div>
      </details>
    </>}
    {s.jobs.filter(j=>j.kind===kind).map(j=><div className="kn-row" key={j.id}>
      <span>{j.status} · {j.done}/{j.total} {j.error}</span>
      {j.status==='running'?<button className="button secondary compact" onClick={()=>void send('pause',{id:j.id})}>{t('Pause')}</button>:
      ['paused','failed'].includes(j.status)&&<button className="button secondary compact" onClick={()=>{if(confirm(t('Resume model usage?')))void send('learn',{resume:j.id,kind,confirm:true});}}>{t('Resume')}</button>}
      {!['done','cancelled'].includes(j.status)&&<button className="button secondary compact" onClick={()=>void send('cancel',{id:j.id})}>{t('Cancel')}</button>}
    </div>)}
  </>;
}
