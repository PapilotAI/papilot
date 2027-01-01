import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type DragEvent } from 'react';
import type { LibraryCollection, LibraryCollections, LibraryPaper, LibraryTagEdit } from '../shared.ts';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { batch, collectionChoices, exportWorks, menuKey, tagLook, useContextMenu, usePreference, useTypeAhead, workDrag, type Location, type Tag } from './library-controls.tsx';
import { WorkDialog, WorkPicker } from './library-dialogs.tsx';
import { hasFiles, type PdfPlace } from './library-import.tsx';
import type { LibraryRequest } from './library-reader.tsx';
import { fold, useWorkAction } from './library-work.tsx';

export interface CollectionRename { key: string; original: string; text: string; saving?: boolean }
interface Props {
  rename?: CollectionRename; setRename: (draft?: CollectionRename) => void;
  request: LibraryRequest; papers: LibraryPaper[]; collections?: LibraryCollection[]; tags: Tag[]; duplicates?: number;
  location: Location; selected: string[]; onPlace: (place: Location) => void; onTags: (tags: string[]) => void;
  refresh: () => void; emptyTrash: () => void; collect: (ids: string[], paper: string) => Promise<void>;
  addPdfs: (files: File[], place: PdfPlace) => void;
}
interface Branch extends Location { key: string; name: string; icon: string; count?: number; children?: Branch[] }
interface Group { key: string; title?: string; branches: Branch[] }
type CollectionEdit = { type: 'new' | 'move' | 'remove' | 'trash'; branch: Branch };
type TagEdit = { type: 'renameTag' | 'deleteTag' | 'color'; tag: Tag };
const folderDrag = 'application/x-papilot-collection';
const folders = '/library/collections';
// Up to this many, a list is quicker to read than to search.
const many = 12;
// The tags shown before “Show more”.
const some = 40;
// A tag that no work has any more stays only while it has a color.
const listed = (tag: Tag) => !!(tag.works || tag.color);
const path = (id: string) => folders + '/' + encodeURIComponent(id);

// Each kind of place has its own group. A place with nothing in it, or with
// the same works as the whole library, stays out.
function places(papers: LibraryPaper[], collections: LibraryCollection[] | undefined, duplicates: number, place: Location['place'], query: string) {
  const nodes = new Map<string, Branch>(), folders: Branch[] = [];
  for (const c of collections ?? []) nodes.set(c.id, { key: 'c' + c.id, name: c.name, icon: 'folder', collectionId: c.id, children: [] });
  for (const c of collections ?? []) (nodes.get(c.parentId ?? '')?.children ?? folders).push(nodes.get(c.id)!);
  if (folders.length || place === 'unfiled') folders.push({ key: 'unfiled', name: t('Unfiled Items'), icon: 'archive', place: 'unfiled' });
  const library: Branch[] = [root()];
  if (collections) library.push({ key: 'recent', name: t('Recently Read'), icon: 'clock', place: 'recent' });
  if (duplicates || place === 'duplicates') library.push({ key: 'duplicates', name: t('Duplicate Items'), icon: 'copy', place: 'duplicates', count: duplicates });
  const groups: Group[] = [
    { key: 'library', branches: library },
    { key: 'papers', title: t('Papers'), branches: papers.map(p => ({ key: 'p' + p.id, name: p.name, icon: 'paper', projectId: p.id })) },
    { key: 'collections', title: t('Collections'), branches: folders },
    { key: 'trash', branches: collections ? [{ key: 'trash', name: t('Trash'), icon: 'trash', place: 'trash' }] : [] },
  ];
  function matches(node: Branch): boolean {
    node.children = node.children?.filter(matches);
    return !!node.children?.length || fold(node.name).includes(query);
  }
  if (query) for (const group of groups) group.branches = group.branches.filter(matches);
  return groups.filter(group => group.branches.length || !query && collections && group.key === 'collections');
}
const root = (): Branch => ({ name: t('My Library'), key: 'root', icon: 'library' });

function dropTarget(accept?: (ids: string[]) => void, move?: (id: string) => void, add?: (files: File[]) => void) {
  return {
    onDragOver(e: DragEvent) {
      const folder = move && e.dataTransfer.types.includes(folderDrag);
      if (!folder && !(accept && e.dataTransfer.types.includes(workDrag)) && !(add && hasFiles(e.dataTransfer))) return;
      e.preventDefault(); e.dataTransfer.dropEffect = folder ? 'move' : 'copy';
      e.currentTarget.setAttribute('data-over', '');
    },
    onDragLeave(e: DragEvent) { e.currentTarget.removeAttribute('data-over'); },
    onDrop(e: DragEvent) {
      e.currentTarget.removeAttribute('data-over');
      const id = e.dataTransfer.getData(folderDrag), data = e.dataTransfer.getData(workDrag);
      if (id && move) move(id);
      else if (data && accept) accept(data.split('\n'));
      else if (add && e.dataTransfer.files.length) add([...e.dataTransfer.files]);
      else return;
      e.preventDefault(); e.stopPropagation();
    },
  };
}

// The title of a group shows and hides what is in the group.
function GroupHead({ title, open, toggle, inside, children, ...rest }: ComponentProps<'div'> & { title: string; open: boolean; toggle?: () => void; inside: boolean }) {
  return <div className="library-nav-head" data-inside={!open && inside || undefined} {...rest}>
    <h2>{toggle ? <button type="button" aria-expanded={open} onClick={toggle}>{title}<Icon name={open ? 'chevronDown' : 'chevronRight'} size={12}/></button> : <span>{title}</span>}</h2>
    {children}
  </div>;
}

export function LibraryNav({ papers, request, collections, tags, duplicates = 0, location, selected, onPlace, onTags, refresh, collect, addPdfs, emptyTrash, rename, setRename }: Props) {
  const [query, setQuery] = useState(''), [closed, setClosed] = usePreference<string[]>('collapsed', []);
  const [focus, setFocus] = useState(''), [editing, edit] = useState<CollectionEdit>();
  const menu = useContextMenu(t('Collection actions')), action = useWorkAction(), ahead = useTypeAhead();
  const last = useRef<{ key: string; time: number }>(null);
  const list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => places(papers, collections, duplicates, location.place, fold(query.trim())), [papers, collections, duplicates, location.place, query]);
  const active = location.collectionId ? 'c' + location.collectionId : location.projectId ? 'p' + location.projectId : location.place ?? 'root';
  const rows: { group: string; branch: Branch; level: number; parent?: string; pos: number; size: number; expanded?: boolean }[] = [];
  function visit(group: string, nodes: Branch[], level = 1, parent?: string) {
    nodes.forEach((branch, i) => {
      const expanded = branch.children?.length ? !!query || !closed.includes(branch.key) : undefined;
      rows.push({ group, branch, level, parent, expanded, pos: i + 1, size: nodes.length });
      if (expanded) visit(group, branch.children!, level + 1, branch.key);
    });
  }
  const isOpen = (group: string) => !!query || !closed.includes(group);
  for (const group of groups) if (isOpen(group.key)) visit(group.key, group.branches);
  const index = (key: string) => rows.findIndex(r => r.branch.key === key);
  const tab = focus && index(focus) >= 0 ? focus : index(active) >= 0 ? active : rows[0]?.branch.key;
  const expand = (key: string, open: boolean) => setClosed(c => open ? c.filter(k => k !== key) : [...c, key]);
  const go = (i: number) => {
    const row = list.current?.querySelectorAll<HTMLElement>('[role=treeitem]')[i];
    row?.focus(); row?.scrollIntoView({ block: 'nearest' });
  };
  const pick = ({ collectionId, projectId, place }: Branch) => onPlace({ collectionId, projectId, place });
  const move = async (id: string, parentId?: string) => {
    if (id === parentId) return;
    await request(path(id), { method: 'PATCH', body: { parentId: parentId ?? null } });
    if (parentId) expand('c' + parentId, true);
    refresh();
  };
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { nameInput.current?.focus(); }, [rename?.key]);
  const startRename = ({ key, name }: Branch) => {
    if (action.busy) return;
    if (rename?.key === key) { nameInput.current?.focus(); return; }
    if (rename && rename.text !== rename.original && !window.confirm(t('Discard unsaved library changes?'))) return;
    setRename({ key, original: name, text: name }); action.setError('');
  };
  function actions(branch: Branch): MenuAction[] {
    const { collectionId: id, key } = branch;
    if (!collections) return [];
    if (key === 'trash') return [{ label: t('Empty Trash…'), icon: 'trash', danger: true, select: emptyTrash }];
    if (key === 'root') return [{ label: t('New collection…'), icon: 'folderPlus', select: create }];
    if (!id) return [];
    return [
      { label: t('New subcollection…'), icon: 'folderPlus', select: () => edit({ type: 'new', branch }) },
      { label: t('Rename collection'), icon: 'pencil', hint: 'F2', select: () => startRename(branch) },
      { label: t('Move to…'), icon: 'folder', select: () => edit({ type: 'move', branch }) },
      { label: t('Export collection…'), icon: 'download', select: () => action.run(() => exportWorks(request, { collectionId: id, nested: true })) },
      { label: t('Delete collection…'), divider: true, icon: 'trash', select: () => edit({ type: 'remove', branch }) },
      { label: t('Delete collection and works…'), danger: true, icon: 'trash', select: () => edit({ type: 'trash', branch }) },
    ];
  }
  const create = () => edit({ type: 'new', branch: root() });
  const treeOf = ({ key: group, title }: Group) => <div role="tree" aria-label={title ?? (group === 'trash' ? t('Trash') : t('Library'))}>
    {rows.map(({ group: owner, branch, level, parent, expanded, pos, size }, i) => {
      if (owner !== group) return;
      const { key, name, icon, count, collectionId, projectId } = branch, items = actions(branch);
      const selected = key === active;
      const file = (workIds: string[]) => action.run(() => projectId ? collect(workIds, projectId)
        : batch(request, '/library/works/collections', { workIds, add: [collectionId] }, refresh));
      const target = collectionId || projectId || key === 'root';
      return <div key={key} role="treeitem" className={'nav-link' + (selected ? ' active' : '')} aria-label={name} aria-level={level} aria-setsize={size} aria-posinset={pos} aria-selected={selected} aria-expanded={expanded}
        tabIndex={key === tab ? 0 : -1} title={name} style={{ '--level': level - 1 } as CSSProperties} onFocus={() => setFocus(key)}
        draggable={!!collectionId && !rename} onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData(folderDrag, collectionId!); }}
        {...(target ? dropTarget(key === 'root' ? undefined : file, projectId ? undefined : id => action.run(() => move(id, collectionId)), files => addPdfs(files, { collectionId, projectId })) : {})}
        onContextMenu={e => menu.open(e, items)}
        onClick={e => {
          if ((e.target as Element).closest('input,button,.menu-anchor')) return;
          e.currentTarget.focus();
          const time = performance.now(), previous = last.current;
          last.current = { time, key };
          if (collectionId && selected && previous?.key === key && time - previous.time > 450 && time - previous.time < 1600) startRename(branch);
          else if (e.detail === 2 && expanded !== undefined) expand(key, !expanded);
          else pick(branch);
        }}
        onKeyDown={e => {
          if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
          if (menuKey(e)) return menu.open(e, items);
          if (e.key === 'F2' && collectionId) startRename(branch);
          else if (e.key === 'Delete' && collectionId) edit({ type: 'remove', branch });
          else if (e.key === 'ArrowRight') { if (expanded) go(i + 1); else expand(key, true); }
          else if (e.key === 'ArrowLeft') { if (expanded) expand(key, false); else if (parent) go(index(parent)); }
          else if (e.key === 'ArrowUp') go(i - 1);
          else if (e.key === 'ArrowDown') go(i + 1);
          else if (e.key === 'Home') go(0);
          else if (e.key === 'End') go(rows.length - 1);
          else if (e.key === '*') setClosed(c => c.filter(k => !rows.some(r => r.parent === parent && r.branch.key === k)));
          else if (e.key === 'Enter' || e.key === ' ') pick(branch);
          else if (e.key.length === 1 && !e.altKey && !e.ctrlKey && !e.metaKey) {
            const prefix = ahead(e.key);
            const next = rows.slice(i + 1).concat(rows.slice(0, i + 1)).find(r => fold(r.branch.name).startsWith(prefix));
            if (next) go(index(next.branch.key));
          } else return;
          e.preventDefault(); e.stopPropagation();
        }}>
        <Icon name={icon} size={16}/>
        {rename?.key === key ? <input ref={nameInput} aria-label={t('Collection name')} value={rename.text} onFocus={e => e.currentTarget.select()} readOnly={action.busy}
          onChange={e => setRename({ ...rename, text: e.target.value })}
          onBlur={e => {
            const next = e.target.value.trim();
            if (action.busy) return;
            if (!next || next === name || next === rename.original) { action.setError(''); setRename(); return; }
            void action.run(async () => {
              setRename({ ...rename, saving: true });
              try {
                for (let was = rename.original; ;) {
                  try { await request(path(collectionId!), { method: 'PATCH', body: { name: next, was } }); break; }
                  catch (error) {
                    if ((error as { code?: string }).code !== 'COLLECTION_CHANGED') throw error;
                    const latest = await request<LibraryCollections>(folders);
                    was = latest.collections.find(c => c.id === collectionId)?.name ?? was;
                    if (was !== next && !window.confirm(t('This collection is now called “{name}”. Replace that name?', { name: was }))) {
                      setRename(rename); refresh(); return;
                    }
                  }
                }
              } catch (error) { setRename(rename); throw error; }
              setRename(); refresh();
            });
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') e.currentTarget.value = name;
            else if (e.key !== 'Enter') return;
            e.stopPropagation(); e.preventDefault(); go(i);
          }}/> : <span className="tree-label">{name}</span>}
        {items.length > 0 && key !== 'root' && <ActionMenu tabIndex={key === tab ? 0 : -1} label={t('Actions for {name}', { name })} actions={items}/>}
        {!!count && <span className="count" aria-hidden="true">{count}</span>}
        {expanded !== undefined && <button type="button" className="tree-twisty" tabIndex={-1} aria-label={expanded ? t('Collapse') : t('Expand')}
          onClick={() => { go(i); expand(key, !expanded); }}><Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={13}/></button>}
      </div>;
    })}
  </div>;
  return <>
    {(query || papers.length + (collections?.length ?? 0) > many) && <search className="task-search"><Icon name="search" size={14}/><input type="search" aria-label={t('Find a collection')} placeholder={t('Find a collection')} value={query}
      onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'ArrowDown') { e.preventDefault(); go(0); } }}/></search>}
    <div ref={list} className="library-tree">
      <div className="library-places">
        {groups.filter(group => group.key !== 'trash').map(group => <section key={group.key}>
          {group.title && <GroupHead title={group.title} open={isOpen(group.key)} toggle={group.branches.length && !query ? () => expand(group.key, !isOpen(group.key)) : undefined}
            inside={group.key === 'papers' ? !!location.projectId : !!location.collectionId || location.place === 'unfiled'}
            {...(group.key === 'collections' ? dropTarget(undefined, id => action.run(() => move(id))) : {})}>
            {group.key === 'collections' && <button className="icon-button" type="button" aria-label={t('New collection')} title={t('New collection')} onClick={create}><Icon name="folderPlus" size={15}/></button>}
          </GroupHead>}
          {group.branches.length > 0 && isOpen(group.key) && treeOf(group)}
        </section>)}
        <TagSelector open={!closed.includes('tags')} toggle={() => expand('tags', closed.includes('tags'))} tags={tags} selected={selected}
          onTags={onTags} request={request} refresh={refresh} addPdfs={addPdfs}/>
      </div>
      {groups.filter(group => group.key === 'trash').map(group => <div key={group.key}>{treeOf(group)}</div>)}
    </div>
    {menu.popup}
    {action.error && <div role="alert" className="work-error">{action.error}<button type="button" onClick={() => action.setError('')}>{t('Dismiss')}</button></div>}
    {editing && <NavDialog edit={editing} collections={collections ?? []} close={() => edit(undefined)} save={async name => {
      const branch = editing.branch, parentId = branch.collectionId;
      if (editing.type === 'new') {
        await request(folders, { method: 'POST', body: { name, parentId } });
        expand('collections', true); expand(branch.key, true); setQuery('');
      } else if (editing.type === 'move') { await move(parentId!, name); edit(undefined); return; }
      else {
        const result = await request<{ failed?: { error: string }[] }>(path(parentId!) + (editing.type === 'trash' ? '?works=1' : ''), { method: 'DELETE' });
        if (result.failed?.length) action.setError(result.failed[0].error);
        if (location.collectionId && !collectionChoices(collections ?? [], parentId).some(c => c.id === location.collectionId)) onPlace({});
      }
      edit(undefined); refresh();
    }}/>}
  </>;
}

export function TagSelector({ open, toggle, tags, selected, onTags, request, refresh, addPdfs }: Pick<Props, 'tags' | 'selected' | 'onTags' | 'request' | 'refresh' | 'addPdfs'> & {
  open: boolean; toggle: () => void;
}) {
  const [editing, edit] = useState<TagEdit>();
  const action = useWorkAction();
  const drop = (workIds: string[], name: string) => action.run(() => batch(request, '/library/works/tags', { workIds, tags: [name] }, refresh));
  const [query, setQuery] = useState(''), [count, setCount] = useState(some);
  const menu = useContextMenu(t('Tag actions'));
  const filtered = useMemo(() => {
    const needle = fold(query.trim());
    const visible = tags.filter(tag => (listed(tag) || selected.includes(tag.name)) && fold(tag.name).includes(needle));
    for (const name of selected) if (!visible.some(tag => tag.name === name)) visible.push({ name, works: 0 });
    return visible.sort((a, b) => (a.position ?? 10) - (b.position ?? 10));
  }, [query, tags, selected]);
  function actions(tag: Tag): MenuAction[] {
    return [
      { label: t('Assign color…'), icon: 'palette', select: () => edit({ type: 'color', tag }) },
      { label: t('Rename tag…'), icon: 'pencil', select: () => edit({ type: 'renameTag', tag }) },
      { label: t('Delete tag…'), icon: 'trash', danger: true, select: () => edit({ type: 'deleteTag', tag }) },
    ];
  }
  if (!selected.length && !tags.some(listed) && !editing) return null;
  // A tag in use stays in view, however many come before it.
  const shown = filtered.filter((tag, i) => i < count || selected.includes(tag.name));
  return <section aria-label={t('Tags')}>
    <GroupHead title={t('Tags')} open={open} toggle={toggle} inside={selected.length > 0}>
      {selected.length === 1 && <ActionMenu label={t('Tag actions')} actions={actions(tags.find(tag => tag.name === selected[0]) ?? { name: selected[0], works: 0 })}/>}
      {selected.length > 0 && <button type="button" className="icon-button" aria-label={t('Clear tags')} title={t('Clear tags')} onClick={() => onTags([])}><Icon name="close" size={14}/></button>}
    </GroupHead>
    {open && <>{(query || tags.length > many) && <search className="task-search"><Icon name="search" size={14}/><input type="search" aria-label={t('Filter tags')} placeholder={t('Filter tags')} value={query}
      onChange={e => { setQuery(e.target.value); setCount(some); }}/></search>}
    <div className="library-tags">
      {shown.map(tag => {
        const { name, works, color, position } = tag;
        const active = selected.includes(name);
        return <button key={name} type="button" {...tagLook(color)} aria-pressed={active} data-dim={!works && !active || undefined}
          title={position ? name + ' (' + position + ')' : name} onClick={() => onTags(active ? selected.filter(n => n !== name) : [...selected, name])}
          onContextMenu={e => menu.open(e, actions(tag))} onKeyDown={e => { if (menuKey(e)) menu.open(e, actions(tag)); }}
          {...dropTarget(ids => drop(ids, name), undefined, files => addPdfs(files, { tag: name }))}>
          <span>{name}</span>
        </button>;
      })}
    </div>
    {shown.length < filtered.length && <button type="button" className="button ghost compact" onClick={() => setCount(count + 100)}>{t('Show more')}</button>}</>}
    {menu.popup}
    {action.error && <div role="alert" className="work-error">{action.error}<button type="button" onClick={() => action.setError('')}>{t('Dismiss')}</button></div>}
    {editing && <NavDialog edit={editing} collections={[]} close={() => edit(undefined)} save={async (name, value) => {
      const old = editing.tag.name;
      const body: LibraryTagEdit = { name: old, ...(editing.type === 'renameTag' ? { rename: name } : value) };
      await request('/library/tags', { method: editing.type === 'deleteTag' ? 'DELETE' : 'PATCH', body });
      if (selected.includes(old) && editing.type !== 'color') onTags([...new Set(selected.flatMap(n => n !== old ? [n] : body.rename ? [body.rename] : []))]);
      edit(undefined); refresh();
    }}/>}
  </section>;
}

function NavDialog({ edit, collections, close, save }: {
  edit: CollectionEdit | TagEdit; collections: LibraryCollection[]; close: () => void;
  save: (value: string, tag?: Partial<LibraryTagEdit>) => Promise<void>;
}) {
  const action = useWorkAction(), tag = 'tag' in edit ? edit.tag : undefined;
  const [name, setName] = useState(tag?.name ?? ''), [color, setColor] = useState(tag?.color ?? '#3566dd'), [position, setPosition] = useState(tag?.position ?? 1);
  const title = { new: t('New collection'), move: t('Move collection'), remove: t('Delete collection'), trash: t('Delete collection and works'),
    renameTag: t('Rename tag'), deleteTag: t('Delete tag'), color: t('Assign color') }[edit.type];
  const danger = ['trash', 'remove', 'deleteTag'].includes(edit.type);
  const submit = (clear = false) => action.run(() => save(name.trim(), edit.type === 'color' ? clear ? { color: null } : { color, position } : undefined));
  return <WorkDialog title={title} close={close} busy={action.busy} error={action.error} actions={<>
    {tag?.color && edit.type === 'color' && <button type="button" className="button secondary" disabled={action.busy} onClick={() => submit(true)}>{t('Remove color')}</button>}
    <button type="button" className="button ghost" data-initial={danger ? '' : undefined} disabled={action.busy} onClick={close}>{t('Cancel')}</button>
    <button type="button" className={danger ? 'button danger' : 'button primary'} disabled={action.busy || (edit.type === 'new' || edit.type === 'renameTag') && !name.trim()}
      onClick={() => submit()}>{danger ? t('Delete') : edit.type === 'new' ? t('Create') : t('Save')}</button>
  </>}>
    {'branch' in edit && edit.branch.collectionId && <strong>{edit.branch.name}</strong>}
    {tag && <strong>{tag.name}</strong>}
    {edit.type === 'move' ? <WorkPicker items={[{ id: '', name: t('My Library') }, ...collectionChoices(collections, edit.branch.collectionId)]}
      label={t('Move to')} value={name} icon="folder" prompt={t('Find a collection')} onPick={setName}/>
      : edit.type === 'color' ? <><label>{t('Color')}<input type="color" value={color} onChange={e => setColor(e.target.value)}/></label>
        <label>{t('Position')}<select value={position} onChange={e => setPosition(Number(e.target.value))}>{Array.from({ length: 9 }, (_, i) => <option key={i}>{i + 1}</option>)}</select></label></>
      : edit.type === 'deleteTag' ? t('Remove this tag from every work?')
      : edit.type === 'trash' ? t('Delete this collection and all subcollections? Their works will move to the trash. Cited works stay in the library.')
      : edit.type === 'remove' ? t('Delete this collection and all subcollections? Their works stay in the library.')
      : <label>{edit.type === 'new' ? t('Collection name') : t('Tag name')}<input data-initial="" value={name} disabled={action.busy} onChange={e => setName(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && name.trim()) void submit(); }}/></label>}
  </WorkDialog>;
}
