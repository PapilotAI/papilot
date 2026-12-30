import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { RepositoryFiles } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { BINARY, DeleteConfirmDialog, IMAGE, INLINE_IMAGE, INLINE_PDF, PreviewDialog, ancestors, collectDrop, rawFileRoute, tree, type Folder } from './repository-files.tsx';
import type { ImportFile } from './import-files.ts';
import './project-files.css';

// The project's files in the lower half of the sidebar: folders expand and
// collapse here, text files open in the source editor, and any root
// document can be compiled as the paper's main file. File and folder actions
// (create, upload, rename, delete) live directly in this tree.
type Api = <T>(route: string, body?: unknown) => Promise<T>;

function readFolders(key: string): Set<string> | null {
  try {
    const saved: unknown = JSON.parse(browserStorage.getItem(key) || 'null');
    return Array.isArray(saved) ? new Set(saved.filter((item): item is string => typeof item === 'string')) : null;
  } catch { return null; }
}

function fileIcon(file: string, root?: true) {
  if (root) return 'paper';
  if (IMAGE.test(file)) return 'image';
  if (/\.bib$/i.test(file)) return 'book';
  return 'paper';
}

export function ProjectFileTree({ api, projectId, version, mainDocument, editing, canReveal, onOpen, onSetMain }: {
  api: Api; projectId: string;
  /** Changes when the file list or the main document may have changed. */
  version: string;
  mainDocument?: string | null;
  editing?: string | null;
  canReveal?: boolean;
  onOpen: (file: string) => void;
  onSetMain: (file: string) => Promise<void>;
}) {
  const [sidebarFilesHeight, setSidebarFilesHeight] = useState<number | null>(() => {
    const saved = Number(browserStorage.getItem('papilot:sidebar-files-height'));
    return Number.isFinite(saved) && saved >= 32 ? Math.round(saved) : null;
  });
  useEffect(() => {
    if (sidebarFilesHeight === null) browserStorage.removeItem('papilot:sidebar-files-height');
    else browserStorage.setItem('papilot:sidebar-files-height', String(sidebarFilesHeight));
  }, [sidebarFilesHeight]);
  const [files, setFiles] = useState<RepositoryFiles | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInputId = useId(), folderInputId = useId(), renameInputId = useId();
  // Collapsed until the author opens it, so a paper's repository is not
  // enumerated just to show the workspace.
  const [collapsed, setCollapsed] = useState(() => browserStorage.getItem(`papilot:tree-collapsed:${projectId}`) !== '0');
  const [switching, setSwitching] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<{ path: string; folder: boolean } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const filePicker = useRef<HTMLInputElement>(null), folderPicker = useRef<HTMLInputElement>(null);
  const uploadDir = useRef('');
  const openKey = `papilot:tree-open:${projectId}`;
  const [open, setOpen] = useState<Set<string> | null>(() => readFolders(openKey));
  const request = useRef(0);
  const applyFiles = useCallback((next: RepositoryFiles) => {
    setFiles({ document: next.document ?? null, files: Array.isArray(next.files) ? next.files : [], folders: Array.isArray(next.folders) ? next.folders : [] });
    setError(null);
  }, []);
  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await api<RepositoryFiles>(`/projects/${projectId}/files`);
      if (id !== request.current) return;
      applyFiles(next);
    } catch (failure) {
      if (id === request.current) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [api, projectId, applyFiles]);
  useEffect(() => { setFiles(null); setError(null); }, [projectId]);
  useEffect(() => { if (!collapsed) void load(); }, [load, collapsed, version, mainDocument]);
  useEffect(() => {
    if (collapsed) return;
    const refresh = () => void load();
    window.addEventListener('focus', refresh);
    window.addEventListener('papilot:manuscript', refresh);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('papilot:manuscript', refresh); };
  }, [collapsed, load]);
  useEffect(() => {
    const open = () => {
      setCollapsed(false);
      browserStorage.setItem(`papilot:tree-collapsed:${projectId}`, '0');
    };
    window.addEventListener('papilot:project-tree-open', open);
    return () => window.removeEventListener('papilot:project-tree-open', open);
  }, [projectId]);
  const document = files?.document ?? mainDocument ?? null;
  const folders = open ?? new Set(ancestors(document));
  useEffect(() => {
    if (collapsed || !document) return;
    const needed = ancestors(document);
    setOpen(current => {
      const base = current ?? new Set<string>();
      if (needed.every(path => base.has(path))) return current;
      const next = new Set([...base, ...needed]);
      browserStorage.setItem(openKey, JSON.stringify([...next]));
      return next;
    });
  }, [collapsed, document]);
  useEffect(() => {
    if (!editing) return;
    const needed = ancestors(editing);
    setOpen(current => {
      const base = current ?? new Set(ancestors(document));
      if (needed.every(path => base.has(path))) return current;
      const next = new Set([...base, ...needed]);
      browserStorage.setItem(openKey, JSON.stringify([...next]));
      return next;
    });
  }, [editing]);
  const toggleFolder = (path: string) => {
    setOpen(current => {
      const next = new Set(current ?? folders);
      if (!next.delete(path)) next.add(path);
      browserStorage.setItem(openKey, JSON.stringify([...next]));
      return next;
    });
  };
  const toggleCollapsed = () => {
    setCollapsed(current => {
      const next = !current;
      browserStorage.setItem(`papilot:tree-collapsed:${projectId}`, next ? '1' : '0');
      return next;
    });
  };
  const expandFolders = useCallback((paths: string[]) => {
    if (!paths.length) return;
    setOpen(current => {
      const base = current ?? new Set(ancestors(document));
      const next = new Set([...base, ...paths]);
      browserStorage.setItem(openKey, JSON.stringify([...next]));
      return next;
    });
  }, [document, openKey]);
  useEffect(() => { folderPicker.current?.setAttribute('webkitdirectory', ''); }, []);
  const root = useMemo(() => files && tree(files.files, files.folders), [files]);
  async function openPath(file: string) {
    if (BINARY.test(file)) {
      if (INLINE_IMAGE.test(file) || INLINE_PDF.test(file)) { setPreview(file); return; }
      const link = window.document.createElement('a');
      link.href = rawFileRoute(projectId, file, true);
      link.download = file.slice(file.lastIndexOf('/') + 1);
      link.click();
      return;
    }
    onOpen(file);
  }
  async function makeMain(file: string) {
    if (switching) return;
    setSwitching(file);
    try { await onSetMain(file); await load(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setSwitching(null); }
  }
  function chooseFiles(dir = '') {
    uploadDir.current = dir;
    if (filePicker.current) { filePicker.current.value = ''; filePicker.current.click(); }
  }
  function chooseFolder(dir = '') {
    uploadDir.current = dir;
    if (folderPicker.current) { folderPicker.current.value = ''; folderPicker.current.click(); }
  }
  async function uploadItems(items: ImportFile[], targetDir = '') {
    if (!items.length || busy) return;
    setBusy(true); setActionError(null); setStatus(t('Uploading…'));
    try {
      const body = new FormData();
      for (const item of items) body.append('files', item.file, encodeURIComponent(item.path));
      const query = targetDir ? `?dir=${encodeURIComponent(targetDir)}` : '';
      const result = await api<RepositoryFiles & { uploaded: string[] }>(`/projects/${projectId}/files/upload${query}`, body);
      applyFiles(result);
      if (collapsed) {
        setCollapsed(false);
        browserStorage.setItem(`papilot:tree-collapsed:${projectId}`, '0');
      }
      const dirs = new Set<string>();
      if (targetDir) { dirs.add(targetDir); for (const anc of ancestors(targetDir)) dirs.add(anc); }
      for (const rel of result.uploaded || []) for (const anc of ancestors(rel)) dirs.add(anc);
      expandFolders([...dirs]);
      const count = result.uploaded?.length || items.length;
      setStatus(tn(count, 'Added {n} file', 'Added {n} files'));
      window.dispatchEvent(new Event('papilot:manuscript'));
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
      setStatus(null);
    } finally { setBusy(false); }
  }
  async function handleDrop(event: React.DragEvent, targetDir = '') {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    try {
      const items = await collectDrop(event.dataTransfer);
      if (!items.length) return;
      if (collapsed) {
        setCollapsed(false);
        browserStorage.setItem(`papilot:tree-collapsed:${projectId}`, '0');
      }
      await uploadItems(items, targetDir);
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
      setStatus(null);
    }
  }
  async function submitNewFile(event: React.FormEvent) {
    event.preventDefault();
    const target = newFileName.trim();
    if (!target || busy) return;
    setBusy(true); setActionError(null);
    try {
      const result = await api<RepositoryFiles & { path: string }>(`/projects/${projectId}/files/file`, { path: target });
      applyFiles(result);
      expandFolders(ancestors(result.path));
      setCreatingFile(false); setNewFileName(''); setStatus(t('File created'));
      window.dispatchEvent(new Event('papilot:manuscript'));
      if (!BINARY.test(result.path)) onOpen(result.path);
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function submitNewFolder(event: React.FormEvent) {
    event.preventDefault();
    const target = newFolderName.trim();
    if (!target || busy) return;
    setBusy(true); setActionError(null);
    try {
      const result = await api<RepositoryFiles & { path: string }>(`/projects/${projectId}/files/folder`, { path: target });
      applyFiles(result);
      expandFolders([...ancestors(result.path), result.path]);
      setCreatingFolder(false); setNewFolderName(''); setStatus(t('Folder created'));
      window.dispatchEvent(new Event('papilot:manuscript'));
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!renaming || busy) return;
    const to = renaming.value.trim();
    if (!to || to === renaming.path) { setRenaming(null); return; }
    setBusy(true); setActionError(null);
    try {
      const result = await api<RepositoryFiles & { from: string; to: string }>(`/projects/${projectId}/files/rename`, { from: renaming.path, to });
      applyFiles(result);
      expandFolders(ancestors(result.to));
      setRenaming(null); setStatus(t('Renamed'));
      window.dispatchEvent(new Event('papilot:manuscript'));
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function confirmDelete() {
    if (!deleting || busy) return;
    setBusy(true); setActionError(null); setDeleteError(null);
    try {
      const result = await api<RepositoryFiles>(`/projects/${projectId}/files/delete`, { path: deleting.path });
      applyFiles(result);
      setDeleting(null); setStatus(t('Deleted'));
      window.dispatchEvent(new Event('papilot:manuscript'));
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function revealInFolder(target?: string) {
    setActionError(null);
    try { await api(`/projects/${projectId}/files/reveal`, target ? { path: target } : {}); }
    catch (failure) { setActionError(failure instanceof Error ? failure.message : String(failure)); }
  }
  const rows = (folder: Folder, depth: number): React.ReactNode[] => [
    ...folder.folders.map(child => {
      const expanded = folders.has(child.path);
      const isRenaming = renaming?.path === child.path;
      return <li key={'d:' + child.path} role="treeitem" aria-expanded={expanded} className={'project-file-row folder' + (dropTarget === child.path ? ' drop-target' : '')}
        onDragOver={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; setDropTarget(child.path); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === child.path) setDropTarget(null); }}
        onDrop={event => void handleDrop(event, child.path)}>
        {isRenaming ? <form className="repo-inline-form" style={{ paddingLeft: `calc(8px + ${depth} * 16px)` }} onSubmit={event => void submitRename(event)}>
          <label className="sr-only" htmlFor={renameInputId}>{t('New path for {name}', { name: child.path })}</label>
          <input id={renameInputId} className="repo-inline-input" value={renaming.value} autoFocus disabled={busy} onChange={event => setRenaming({ ...renaming, value: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); } }}/>
          <button type="submit" className="icon-button" disabled={busy} aria-label={t('Save name')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setRenaming(null)}><Icon name="close" size={12}/></button>
        </form> : <div className="project-file-line">
          <button type="button" className="project-file-entry" style={{ '--depth': depth } as React.CSSProperties} title={child.path} aria-expanded={expanded} onClick={() => toggleFolder(child.path)}>
            <Icon name="chevronRight" size={12}/><Icon name="folder" size={13}/><span className="project-file-name">{child.name}</span>
          </button>
          <span className="project-file-actions">
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Upload files to {folder}', { folder: child.path })} title={t('Upload files to {folder}', { folder: child.path })} onClick={() => chooseFiles(child.path)}><Icon name="upload" size={12}/></button>
            <button type="button" className="icon-button" disabled={busy} aria-label={t('New file in {folder}', { folder: child.path })} title={t('New file')} onClick={() => { setCreatingFile(true); setNewFileName(child.path + '/'); setCreatingFolder(false); setActionError(null); }}><Icon name="plus" size={12}/></button>
            {canReveal && <button type="button" className="icon-button" disabled={busy} aria-label={t('Show {name} in folder', { name: child.path })} title={t('Show in folder')} onClick={() => void revealInFolder(child.path)}><Icon name="external" size={12}/></button>}
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Rename {name}', { name: child.path })} title={t('Rename')} onClick={() => setRenaming({ path: child.path, value: child.path })}><Icon name="pen" size={12}/></button>
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Delete {name}', { name: child.path })} title={t('Delete')} onClick={() => { setDeleteError(null); setDeleting({ path: child.path, folder: true }); }}><Icon name="trash" size={12}/></button>
          </span>
        </div>}
        {expanded && <ul role="group">{rows(child, depth + 1)}</ul>}
      </li>;
    }),
    ...folder.files.map(file => {
      const selected = file.path === editing;
      const isMain = file.path === document;
      const rootDocument = Boolean(file.root || file.compilable);
      const isRenaming = renaming?.path === file.path;
      return <li key={'f:' + file.path} role="treeitem" aria-selected={selected} className={'project-file-row file' + (selected ? ' is-active' : '') + (isMain ? ' is-main' : '')}>
        {isRenaming ? <form className="repo-inline-form" style={{ paddingLeft: `calc(26px + ${depth} * 16px)` }} onSubmit={event => void submitRename(event)}>
          <label className="sr-only" htmlFor={renameInputId}>{t('New path for {name}', { name: file.path })}</label>
          <input id={renameInputId} className="repo-inline-input" value={renaming.value} autoFocus disabled={busy} onChange={event => setRenaming({ ...renaming, value: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); } }}/>
          <button type="submit" className="icon-button" disabled={busy} aria-label={t('Save name')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setRenaming(null)}><Icon name="close" size={12}/></button>
        </form> : <div className="project-file-line">
          <button type="button" className="project-file-entry" style={{ '--depth': depth } as React.CSSProperties} title={file.path} aria-current={selected ? 'true' : undefined} onClick={() => void openPath(file.path)}>
            <Icon name={fileIcon(file.path, file.root)} size={13}/><span className="project-file-name">{file.name}</span>
            {isMain && <span className="project-file-badge">{t('Main')}</span>}
          </button>
          {isMain && <span className="project-file-state" role="img" aria-label={t('Main document')} title={t('Main document')}><Icon name="check" size={12}/></span>}
          <span className="project-file-actions">
            {!isMain && rootDocument ? <button type="button" className="icon-button project-file-compile" disabled={Boolean(switching)} aria-label={t('Set {name} as main document', { name: file.name })} title={t('Set as main document')} onClick={() => void makeMain(file.path)}>
              {switching === file.path ? <span className="spinner"/> : <Icon name="compile" size={12}/>}
            </button> : null}
            {canReveal && <button type="button" className="icon-button" disabled={busy} aria-label={t('Show {name} in folder', { name: file.path })} title={t('Show in folder')} onClick={() => void revealInFolder(file.path)}><Icon name="external" size={12}/></button>}
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Rename {name}', { name: file.path })} title={t('Rename')} onClick={() => setRenaming({ path: file.path, value: file.path })}><Icon name="pen" size={12}/></button>
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Delete {name}', { name: file.path })} title={t('Delete')} onClick={() => { setDeleteError(null); setDeleting({ path: file.path, folder: false }); }}><Icon name="trash" size={12}/></button>
          </span>
        </div>}
      </li>;
    }),
  ];
  const expandTree = () => {
    if (!collapsed) return;
    setCollapsed(false);
    browserStorage.setItem(`papilot:tree-collapsed:${projectId}`, '0');
  };
  function resizeFiles(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const sidebar = event.currentTarget.closest('.sidebar');
    const tasks = sidebar?.querySelector<HTMLElement>('.sidebar-tasks, .task-list');
    const files = sidebar?.querySelector<HTMLElement>('.project-files');
    if (!tasks || !files) return;
    event.preventDefault();
    event.currentTarget.focus();
    const startY = event.clientY;
    const minTasks = 80;
    const tasksHeight = tasks.getBoundingClientRect().height;
    const startHeight = files.getBoundingClientRect().height;
    const minHeight = files.dataset.collapsed !== undefined ? 32 : 96;
    const maxHeight = Math.max(startHeight, startHeight + tasksHeight - minTasks);
    const move = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientY - startY;
      const next = Math.round(Math.max(minHeight, Math.min(maxHeight, startHeight - delta)));
      setSidebarFilesHeight(next);
    };
    const stop = () => {
      window.document.removeEventListener('pointermove', move);
      window.document.removeEventListener('pointerup', stop);
      window.document.removeEventListener('pointercancel', stop);
      window.document.body.classList.remove('resizing', 'resizing-rows');
    };
    window.document.body.classList.add('resizing', 'resizing-rows');
    window.document.addEventListener('pointermove', move);
    window.document.addEventListener('pointerup', stop);
    window.document.addEventListener('pointercancel', stop);
  }
  function resizeFilesByKey(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Home' || event.key === 'Enter') {
      event.preventDefault();
      setSidebarFilesHeight(null);
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' ? 16 : -16;
    const files = event.currentTarget.nextElementSibling;
    const height = files?.getBoundingClientRect().height ?? 200;
    setSidebarFilesHeight(current => Math.max(32, Math.round((current ?? height) + step)));
  }

  return <>
    <div className="project-files-resizer" role="separator" aria-orientation="horizontal" tabIndex={0} aria-label={t('Resize sidebar sections')} title={t('Drag to resize · Double-click to reset')}
      onPointerDown={resizeFiles} onDoubleClick={() => setSidebarFilesHeight(null)} onKeyDown={resizeFilesByKey}/>
    <section style={{ '--sidebar-files-height': sidebarFilesHeight === null ? undefined : `${sidebarFilesHeight}px` } as React.CSSProperties} className={'project-files' + (dropTarget === '' ? ' drop-target' : '')} aria-label={t('Project files')} data-collapsed={collapsed || undefined}
      onDragOver={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDropTarget(''); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === '') setDropTarget(null); }}
      onDrop={event => void handleDrop(event, '')}>
      <input ref={filePicker} type="file" multiple hidden onChange={event => {
        const list = Array.from(event.target.files || []).map(file => ({ file, path: file.name }));
        void uploadItems(list, uploadDir.current);
      }}/>
      <input ref={folderPicker} type="file" multiple hidden onChange={event => {
        const list = Array.from(event.target.files || []).map(file => ({ file, path: file.webkitRelativePath || file.name }));
        void uploadItems(list, uploadDir.current);
      }}/>
      <header className="project-files-header">
        <button type="button" className="project-files-toggle" aria-expanded={!collapsed} onClick={toggleCollapsed}>
          <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12}/><span>{t('Project files')}</span>
        </button>
        <span className="project-files-header-actions" role="group" aria-label={t('Repository file actions')}>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Upload files')} title={t('Upload files')} onClick={() => chooseFiles('')}><Icon name="upload" size={13}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('New file')} title={t('New file')} onClick={() => { expandTree(); setCreatingFile(value => !value); setCreatingFolder(false); setActionError(null); }}><Icon name="plus" size={13}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('New folder')} title={t('New folder')} onClick={() => { expandTree(); setCreatingFolder(value => !value); setCreatingFile(false); setActionError(null); }}><Icon name="folderPlus" size={13}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Upload folder')} title={t('Upload folder')} onClick={() => chooseFolder('')}><Icon name="folder" size={13}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Refresh')} title={t('Refresh')} onClick={() => { setStatus(null); setActionError(null); void load(); }}><Icon name="refresh" size={13}/></button>
          {canReveal && <button type="button" className="icon-button" disabled={busy} aria-label={t('Show in folder')} title={t('Show in folder')} onClick={() => void revealInFolder()}><Icon name="external" size={13}/></button>}
        </span>
      </header>
      {!collapsed && <>
        <div className="project-files-main" title={document || undefined}>
          <span className="project-files-main-label">{t('Main file')}</span>
          <span className="project-files-main-name">{document ? document.slice(document.lastIndexOf('/') + 1) : '—'}</span>
        </div>
        {creatingFile && <form className="repo-inline-form project-files-form" onSubmit={event => void submitNewFile(event)}>
          <label className="sr-only" htmlFor={fileInputId}>{t('File path')}</label>
          <input id={fileInputId} className="repo-inline-input" placeholder={t('e.g. sections/new.tex')} value={newFileName} autoFocus disabled={busy} onChange={event => setNewFileName(event.target.value)}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setCreatingFile(false); } }}/>
          <button type="submit" className="icon-button" disabled={busy || !newFileName.trim()} aria-label={t('Create file')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setCreatingFile(false)}><Icon name="close" size={12}/></button>
        </form>}
        {creatingFolder && <form className="repo-inline-form project-files-form" onSubmit={event => void submitNewFolder(event)}>
          <label className="sr-only" htmlFor={folderInputId}>{t('Folder path')}</label>
          <input id={folderInputId} className="repo-inline-input" placeholder={t('e.g. figures')} value={newFolderName} autoFocus disabled={busy} onChange={event => setNewFolderName(event.target.value)}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setCreatingFolder(false); } }}/>
          <button type="submit" className="icon-button" disabled={busy || !newFolderName.trim()} aria-label={t('Create folder')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setCreatingFolder(false)}><Icon name="close" size={12}/></button>
        </form>}
        {status && <p className="repo-files-status" role="status">{status}</p>}
        {actionError && <p className="repo-files-status error" role="alert">{actionError}</p>}
        <div className="project-files-scroll">
          {root ? <ul role="tree" aria-label={t('Project files')} className="project-files-list">{rows(root, 0)}</ul>
            : error ? <p className="project-files-error" role="alert">{error}<button type="button" className="note-link" onClick={() => void load()}>{t('Retry')}</button></p>
            : <p className="project-files-loading" role="status"><span className="spinner"/><span className="sr-only">{t('Loading files…')}</span></p>}
        </div>
      </>}
      <PreviewDialog projectId={projectId} file={preview} onClose={() => setPreview(null)}/>
      <DeleteConfirmDialog target={deleting} busy={busy} error={deleteError} onCancel={() => { setDeleting(null); setDeleteError(null); }} onConfirm={confirmDelete}/>
    </section>
  </>;
}
