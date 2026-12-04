import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Code2, Eye, File, Files, Folder, FolderOpen, Image, RefreshCw, Save } from 'lucide-react';
import {
  getDeskKernelBridge,
  useLayoutStore,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
} from '../../kernel/client';
import {
  FILE_EXPLORER_RPC,
  FILE_EXPLORER_MAX_TEXT_BYTES,
  type FileExplorerEntry,
  type FileExplorerListing,
  type FileExplorerRead,
  type FileExplorerWriteResult,
} from '../../shared/fileExplorerProtocol';
import { PROJECT_RPC, projectOwnerKey, type ProjectEntry } from '../../shared/projectProtocol';
import { contextualFilesProject } from './projectSelection';
import { confirmDiscardExplorerChanges, hasExplorerDrafts, markExplorerDraft } from './drafts';
import { projectFilesManifest } from './manifest';
import { makeStaticPreview } from './preview';
import { syntaxParts } from './syntax';

export const PROJECT_FILES_PANE = 'project-files';
interface ProjectFilesState extends Record<string, unknown> {
  projectId: string;
  projectName: string;
  hostId?: string;
  selectedPath?: string;
  cwd?: string;
  projectOwnerKey?: string;
}
type ProjectFilesContext = Pick<DeskClientContext, 'rpc' | 'ui' | 'bus'>;
type Directory = { listing?: FileExplorerListing; busy: boolean; error?: string };

const button = 'inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs disabled:opacity-45 disabled:cursor-not-allowed enabled:hover:bg-[var(--surface-active)] enabled:cursor-pointer';
const divider = { borderColor: 'var(--border)' };
const muted = { color: 'var(--muted)' };
const editorStyle = {
  tabSize: 4, whiteSpace: 'pre', lineHeight: 1.55, fontVariantLigatures: 'none', scrollbarGutter: 'stable',
} as const;
const normalizeLines = (text: string) => text.replace(/\r\n?/g, '\n');
const isImage = (file: FileExplorerEntry) => /\.(png|jpe?g|webp|gif|bmp|avif|ico)$/i.test(file.name);
const message = (error: unknown) => error instanceof Error ? error.message : '파일 요청을 처리하지 못했습니다.';

function FileTree({ path, dirs, expanded, selected, toggle, open, refresh }: {
  path: string;
  dirs: Map<string, Directory>;
  expanded: ReadonlySet<string>;
  selected: string | undefined;
  toggle: (path: string) => void;
  open: (path: string) => void;
  refresh: (path: string) => void;
}) {
  const dir = dirs.get(path);
  const listing = dir?.listing;
  return <ul className={path ? 'ml-3 border-l pl-1' : ''} style={divider}>
    {dir?.busy && !listing && <li role="status" className="px-2 py-1 text-xs" style={muted}>불러오는 중…</li>}
    {dir?.error && <li className="px-2 py-1 text-xs" role="alert">
      <p className="break-words" style={{ color: 'var(--danger)' }}>{dir.error}</p>
      <button type="button" className={button} style={divider} onClick={() => refresh(path)}>다시 시도</button>
    </li>}
    {listing && listing.entries.length === 0 && <li className="px-2 py-1 text-xs" style={muted}>파일 없음</li>}
    {listing?.entries.map((entry) => {
      const directory = entry.kind === 'directory';
      const isExpanded = directory && expanded.has(entry.path);
      const glyph = directory ? isExpanded ? FolderOpen : Folder : isImage(entry) ? Image : File;
      const Glyph = glyph;
      return <li key={entry.path}>
        <button type="button" title={entry.openable ? entry.path : '이 파일은 미리보기를 지원하지 않습니다.'}
          onClick={() => directory ? toggle(entry.path) : open(entry.path)}
          aria-expanded={directory ? isExpanded : undefined} aria-current={selected === entry.path ? 'true' : undefined}
          disabled={!entry.openable}
          className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded px-1.5 text-left text-xs enabled:cursor-pointer enabled:hover:bg-[var(--surface-active)] disabled:opacity-45"
          style={selected === entry.path ? { background: 'var(--surface-active)', color: 'var(--fg)' } : undefined}>
          {directory ? <ChevronRight size={12} aria-hidden="true" className={isExpanded ? 'rotate-90 shrink-0' : 'shrink-0'} />
            : <span aria-hidden="true" className="w-3 shrink-0" />}
          <Glyph size={14} aria-hidden="true" className="shrink-0" />
          <span className="truncate">{entry.name}</span>
        </button>
        {isExpanded && <FileTree {...{ dirs, expanded, selected, toggle, open, refresh }} path={entry.path} />}
      </li>;
    })}
    {listing?.truncated && <li className="px-2 py-1 text-xs" style={muted}>폴더 항목 일부만 표시했어.</li>}
  </ul>;
}

export function ProjectFilesPane({ tab, ctx, updateState, active }: Pick<PaneComponentProps<ProjectFilesState>, 'tab' | 'updateState' | 'active'> & { ctx: ProjectFilesContext }) {
  const { projectId, projectName, hostId } = tab.state;
  const activeHost = getDeskKernelBridge()?.env.workspaceHostId;
  const wrongHost = hostId !== activeHost;
  const [dirs, setDirs] = useState(new Map<string, Directory>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [document, setDocument] = useState<FileExplorerRead | null>(null);
  const [draft, setDraft] = useState('');
  const [preview, setPreview] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [opening, setOpening] = useState<string>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const highlight = useRef<HTMLPreElement>(null);
  const dirRequests = useRef(new Map<string, symbol>());
  const fileRequest = useRef(0);
  const isDirty = document?.kind === 'text' && draft !== normalizeLines(document.text);
  const image = document?.kind === 'image';
  const html = document?.kind === 'text' && /\.html?$/i.test(document.path);
  const srcdoc = useMemo(() => preview && html ? makeStaticPreview(draft) : '', [preview, html, draft]);
  const fragments = useMemo(() => document?.kind === 'text' && !preview ? syntaxParts(draft, document.path) : [], [document, draft, preview]);
  const oversized = document?.kind === 'text' && new TextEncoder().encode(draft).byteLength > FILE_EXPLORER_MAX_TEXT_BYTES;
  const request = useCallback(<T,>(method: string, path: string, fields: Record<string, unknown> = {}) => {
    if (!projectId || wrongHost) return Promise.reject(new Error('파일의 작업 호스트가 바뀌었어. 프로젝트에서 다시 열어 줘.'));
    return ctx.rpc.invoke<T>(method, { projectId, hostId: hostId ?? 'local', path, ...fields });
  }, [ctx, hostId, projectId, wrongHost]);
  const list = useCallback(async (path: string) => {
    if (!projectId || wrongHost) return;
    const nonce = Symbol(path);
    dirRequests.current.set(path, nonce);
    setDirs((current) => new Map(current).set(path, { listing: current.get(path)?.listing, busy: true }));
    try {
      const listing = await request<FileExplorerListing>(FILE_EXPLORER_RPC.list, path);
      if (dirRequests.current.get(path) === nonce) setDirs((current) => new Map(current).set(path, { listing, busy: false }));
    } catch (error) {
      if (dirRequests.current.get(path) === nonce) setDirs((current) => new Map(current).set(path,
        { listing: current.get(path)?.listing, busy: false, error: message(error) }));
    }
  }, [projectId, request, wrongHost]);
  const toggle = (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      if (!dirs.get(path)?.listing && !dirs.get(path)?.busy) void list(path);
    }
    setExpanded(next);
  };

  const load = useCallback(async (path: string) => {
    const nonce = ++fileRequest.current;
    setOpening(path); setLoading(true); setError(''); setNotice('');
    try {
      const result = await request<FileExplorerRead>(FILE_EXPLORER_RPC.read, path);
      if (nonce !== fileRequest.current) return;
      setDocument(result);
      setDraft(result.kind === 'text' ? normalizeLines(result.text) : '');
      setPreview(false);
      markExplorerDraft(tab.id);
      updateState({ selectedPath: result.path });
    } catch (error) {
      if (nonce === fileRequest.current) setError(message(error));
    } finally {
      if (nonce === fileRequest.current) { setLoading(false); setOpening(undefined); }
    }
  }, [request, tab.id, updateState]);
  const open = async (path: string, force = false) => {
    if (loading || saving || (!force && document?.path === path)) return;
    if (!(await confirmDiscardExplorerChanges(ctx.ui.confirm, tab.id))) return;
    await load(path);
  };

  useEffect(() => {
    void list('');
    // Restore the last file by path, but never restore unverified editor contents.
    if (tab.state.selectedPath) {
      const parts = tab.state.selectedPath.split('/');
      const parents = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
      setExpanded(new Set(parents));
      for (const dir of parents) void list(dir);
      void load(tab.state.selectedPath);
    }
    return () => { dirRequests.current.clear(); ++fileRequest.current; markExplorerDraft(tab.id); };
    // The pane is bound to one project and host until unmount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, hostId]);
  useEffect(() => {
    const unsubscribe = ctx.bus.subscribe('daemon:reconnected', () => {
      if (hostId) for (const path of ['', ...expanded]) void list(path);
    });
    return () => { void unsubscribe(); };
  }, [ctx, expanded, hostId, list]);
  useEffect(() => { if (active && document?.kind === 'text' && !preview) editor.current?.focus(); }, [active, document?.path, preview]);

  const save = async () => {
    if (document?.kind !== 'text' || !isDirty || oversized || saving || loading) return;
    markExplorerDraft(tab.id, 'saving');
    setSaving(true); setError(''); setNotice('');
    try {
      const { revision } = await request<FileExplorerWriteResult>(FILE_EXPLORER_RPC.write, document.path, { text: draft, revision: document.revision });
      setDocument({ ...document, text: draft, revision });
      markExplorerDraft(tab.id);
      setNotice('저장했어');
    } catch (error) {
      markExplorerDraft(tab.id, 'dirty');
      setError(message(error));
    } finally {
      setSaving(false);
    }
  };

  return <section aria-label="프로젝트 파일" className="flex min-h-0 min-w-0 flex-1 flex-col text-xs">
    <header className="flex h-9 shrink-0 items-center gap-2 border-b px-2.5" style={{ ...divider, background: 'var(--card)' }}>
      <Files size={14} aria-hidden="true" style={{ color: 'var(--accent-fg)' }} />
      <h2 className="min-w-0 flex-1 truncate font-semibold" title={projectName}>{projectName}</h2>
      <span className="shrink-0" style={muted}>{hostId ? '서버 프로젝트' : '이 PC'}</span>
      <button type="button" title="파일 목록 새로고침" aria-label="파일 목록 새로고침"
        disabled={!projectId || wrongHost} className={button} style={divider}
        onClick={() => { for (const path of ['', ...expanded]) void list(path); }}>
        <RefreshCw size={12} aria-hidden="true" />
      </button>
    </header>
    {!projectId || wrongHost ? <p role="alert" className="p-3" style={muted}>현재 데몬에 등록된 프로젝트에서 다시 열어 줘.</p>
      : <div className="flex min-h-0 min-w-0 flex-1 flex-col sm:flex-row">
        <nav aria-label="프로젝트 폴더 트리" className="flex max-h-[38%] w-full shrink-0 flex-col overflow-auto border-b p-1 sm:max-h-none sm:w-[34%] sm:max-w-56 sm:min-w-28 sm:border-r sm:border-b-0"
          style={{ ...divider, background: 'var(--sidebar)' }}>
          <FileTree path="" dirs={dirs} expanded={expanded} selected={opening || document?.path}
            toggle={toggle} open={(path) => void open(path)} refresh={(path) => void list(path)} />
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ background: 'var(--bg)' }}>
          <header className="flex min-h-9 flex-wrap items-center gap-1.5 border-b px-2 py-1" style={divider}>
            <span title={document?.path} className="min-w-0 flex-1 truncate font-mono" style={muted}>{document?.path || '파일 편집기'}</span>
            {document && <>
              <button type="button" className={button} style={divider} disabled={saving || loading}
                onClick={() => void open(document.path, true)}>다시 읽기</button>
              {html && <button type="button" className={button} style={divider} aria-pressed={preview} disabled={loading}
                onClick={() => setPreview(!preview)}>
                {preview ? <Code2 size={12} /> : <Eye size={12} />} {preview ? '소스' : '미리보기'}
              </button>}
              {!image && <button type="button" className={button} style={divider}
                title="저장 (Ctrl+S)" disabled={!isDirty || oversized || saving || loading} onClick={() => void save()}>
                <Save size={12} /> {saving ? '저장 중…' : '저장'}
              </button>}
            </>}
          </header>
          {error && <p className="border-b px-2.5 py-1.5" style={{ ...divider, color: 'var(--danger)' }} role="alert">{error}</p>}
          {loading && <p role="status" className="px-2.5 py-1.5" style={muted}>파일을 여는 중…</p>}
          {!document ? <p className="m-auto p-3" style={muted}>트리에서 파일을 선택해.</p>
            : document.kind === 'image' ? <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
              <img src={document.dataUrl} alt={document.path.split('/').at(-1)} className="max-h-full max-w-full object-contain" />
            </div>
              : preview && html ? <iframe title="HTML 정적 미리보기" sandbox="" referrerPolicy="no-referrer" srcDoc={srcdoc}
                className="min-h-0 w-full flex-1 border-0 bg-white" />
                : <div className="relative min-h-0 flex-1 font-mono text-xs">
                  <pre aria-hidden="true" ref={highlight} className="pointer-events-none absolute inset-0 m-0 overflow-hidden px-3 py-2"
                    style={{ ...editorStyle, color: 'var(--fg)' }}>
                    {fragments.map((part, index) => part.token ? <span key={index} style={{ color: `var(--${part.token})` }}>{part.text}</span> : part.text)}
                    {'\n'}
                  </pre>
                  <textarea aria-label="소스 편집기" wrap="off" maxLength={FILE_EXPLORER_MAX_TEXT_BYTES} spellCheck={false} value={draft} ref={editor} readOnly={saving || loading}
                    style={{ ...editorStyle, caretColor: 'var(--fg)', color: 'transparent', resize: 'none' }}
                    className="absolute inset-0 m-0 h-full w-full overflow-auto border-0 bg-transparent px-3 py-2 outline-none"
                    onScroll={(event) => highlight.current?.scrollTo(event.currentTarget.scrollLeft, event.currentTarget.scrollTop)}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      markExplorerDraft(tab.id, value === normalizeLines(document.text) ? undefined : 'dirty');
                      setNotice(''); setDraft(value);
                    }}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                        event.preventDefault(); event.stopPropagation(); void save();
                      }
                    }} />
                </div>}
          <footer className="flex min-h-6 shrink-0 flex-wrap items-center justify-between gap-2 border-t px-2.5" style={{ ...divider, ...muted }}>
            <span role="status">{oversized ? '저장 크기 한도를 초과했어.' : saving ? '저장 중…'
              : isDirty ? '저장하지 않은 변경' : notice || (image ? '읽기 전용 이미지' : '')}</span>
            {preview && <span>정적 미리보기 · 스크립트 및 외부·상대 리소스 차단</span>}
          </footer>
        </div>
      </div>}
  </section>;
}

type ProjectFilesProps = PaneComponentProps<ProjectFilesState> & { ctx: ProjectFilesContext };

function ProjectFilesSelection({ groupId, tab, ctx }: ProjectFilesProps) {
  const activeHost = getDeskKernelBridge()?.env.workspaceHostId;
  const hostId = tab.state.hostId ?? activeHost;
  const catalogHostId = hostId ?? 'local';
  const { cwd, projectOwnerKey: ownerKey } = tab.state;
  const convertTab = useLayoutStore((s) => s.convertTab);
  const [projects, setProjects] = useState<ProjectEntry[]>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  const open = useCallback((project: ProjectEntry) => {
    if (getDeskKernelBridge()?.env.workspaceHostId !== hostId) return;
    convertTab(groupId, tab.id, PROJECT_FILES_PANE, {
      hostId, projectId: project.id, projectName: project.name,
      cwd: project.path, projectOwnerKey: projectOwnerKey(catalogHostId, project.id),
    });
  }, [catalogHostId, convertTab, groupId, hostId, tab.id]);

  useEffect(() => {
    if (hostId !== activeHost) return;
    let alive = true;
    setProjects(undefined);
    setError('');
    void ctx.rpc.invoke<ProjectEntry[]>(PROJECT_RPC.list, { hostId: catalogHostId }).then((list) => {
      if (!alive || getDeskKernelBridge()?.env.workspaceHostId !== hostId) return;
      const contextual = contextualFilesProject(list, cwd, ownerKey, catalogHostId);
      if (contextual) open(contextual);
      else setProjects(list);
    }).catch((failure: unknown) => { if (alive) setError(message(failure)); });
    return () => { alive = false; };
  }, [activeHost, catalogHostId, ctx.rpc, cwd, hostId, open, ownerKey, retry]);

  const hostChanged = hostId !== activeHost;
  return <section aria-label="파일 탐색기" className="flex min-h-0 flex-1 justify-center overflow-y-auto p-6" style={muted}>
    <div className="w-full max-w-[480px] space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold" style={{ color: 'var(--fg)' }}>
        <Files size={16} aria-hidden="true" /> 파일 탐색기
      </h2>
      <p className="text-xs">{hostId ? '연결된 서버' : '이 PC'}에서 열 프로젝트를 선택해.</p>
      {hostChanged ? <p role="alert" className="text-xs">작업 호스트가 바뀌었어. 새 창에서 다시 열어 줘.</p>
        : error ? <div className="space-y-2">
          <p role="alert" className="text-xs">{error}</p>
          <button type="button" className={button} style={divider} onClick={() => setRetry((value) => value + 1)}>다시 시도</button>
        </div>
        : !projects ? <p role="status" className="text-xs">프로젝트를 불러오는 중…</p>
        : projects.length === 0 ? <p role="status" className="text-xs">등록된 프로젝트가 없습니다. 왼쪽 프로젝트 목록에서 폴더를 추가해.</p>
        : <ul className="space-y-1.5">{projects.map((project) => <li key={project.id}>
          <button type="button" className={`${button} w-full min-w-0 text-left`} style={divider} onClick={() => open(project)} title={project.path}>
            <Folder size={15} aria-hidden="true" className="shrink-0" />
            <span className="min-w-0"><span className="block truncate font-medium" style={{ color: 'var(--fg)' }}>{project.name}</span>
              <span className="block truncate" style={muted}>{project.path}</span></span>
          </button>
        </li>)}</ul>}
    </div>
  </section>;
}

const client: ClientPluginModule = {
  activate(ctx) {
    ctx.scope.onDispose(() => window.removeEventListener('beforeunload', warn));
    function warn(event: BeforeUnloadEvent) {
      if (hasExplorerDrafts()) { event.preventDefault(); event.returnValue = true; }
    }
    window.addEventListener('beforeunload', warn);
    ctx.panes.registerType<ProjectFilesState>({
      type: PROJECT_FILES_PANE,
      label: '파일 탐색기',
      description: '등록된 프로젝트의 파일 탐색 및 편집',
      icon: Files,
      order: 70,
      keepAlive: 'group',
      createDefaultState: (init) => ({
        title: typeof init?.projectName === 'string' ? `${init.projectName} · 파일` : '프로젝트 파일',
        state: { projectId: typeof init?.projectId === 'string' ? init.projectId : '',
          projectName: typeof init?.projectName === 'string' ? init.projectName : '프로젝트',
          hostId: typeof init?.hostId === 'string' ? init.hostId : getDeskKernelBridge()?.env.workspaceHostId,
          cwd: typeof init?.cwd === 'string' ? init.cwd : undefined,
          projectOwnerKey: typeof init?.projectOwnerKey === 'string' ? init.projectOwnerKey : undefined },
      }),
      beforeClose: (tab) => confirmDiscardExplorerChanges(ctx.ui.confirm, tab.id),
      onTabDispose: (tab) => markExplorerDraft(tab.id),
      Component: (props) => props.tab.state.projectId
        ? <ProjectFilesPane {...props} ctx={ctx} />
        : <ProjectFilesSelection {...props} ctx={ctx} />,
    });
  },
};

export const projectFilesClientPackage: BuiltinPluginPackage = { manifest: projectFilesManifest, client };
