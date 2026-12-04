import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, date, listen, names, parseChecks } from './api';
import { useDraft } from './draft';
import {
  AssistantRuntimeProvider, ComposerPrimitive, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
} from '@assistant-ui/react';
import './styles.css';

const glyph = { board: '▦', plan: '▤', session: '◉', workers: '✣', repos: '◇', settings: '⚙' };
const label = { board: 'Overview', workers: 'Workers', repos: 'Repositories', settings: 'Settings' };
const marks = { active: 'live', running: 'live', completed: 'good', accepted: 'good', blocked: 'warn', review: 'warn', disconnected: 'warn' };
const age = (time) => time ? date(time) : '—';

function Brand() {
  return <div className="brand"><span className="mark">✣</span><div>Helping Hands<small>TEAM WORKSPACE</small></div></div>;
}

function Badge({ status, children }) {
  return <span className={'badge ' + (marks[status] || '')}>{children || names[status] || status}</span>;
}

function Form({ submit, children, label: buttonLabel = 'Save', secondary }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <form onSubmit={async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try { await submit(Object.fromEntries(new FormData(event.currentTarget))); }
    catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  }}>
    {children}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="form-actions"><button className="primary" disabled={busy}>{busy ? 'Working…' : buttonLabel}</button>{secondary}</div>
  </form>;
}

function Field({ label: title, children }) {
  return <label className="field"><span>{title}</span>{children}</label>;
}

function Modal({ title, close, children }) {
  return <dialog ref={(element) => {
    if (element && !element.open) element.showModal();
  }} onCancel={(event) => { event.preventDefault(); close(); }}>
    <div className="modal-head"><h2>{title}</h2><button aria-label="Close" onClick={close}>×</button></div>
    {children}
  </dialog>;
}

function Auth({ setup, onLogin }) {
  const [joining, setJoining] = useState(false);
  const create = setup || joining;
  return <div className="auth">
    <Brand />
    <section className="panel">
      <h1>{setup ? 'Set up your workspace' : joining ? 'Join the workspace' : 'Welcome back'}</h1>
      <p className="muted">{setup ? 'Use the setup code from your server logs to create the first administrator.' : 'Sign in to your Helping Hands workspace.'}</p>
      <Form label={create ? 'Create account' : 'Sign in'} submit={async (data) => {
        const value = await api(setup ? '/setup' : joining ? '/join' : '/login', data);
        onLogin(value.user);
      }}>
        {create && <Field label="Name"><input name="name" required autoComplete="name" /></Field>}
        <Field label="Email"><input name="email" type="email" autoComplete="username" required /></Field>
        <Field label="Password"><input name="password" type="password" minLength={create ? 12 : 1} autoComplete={create ? 'new-password' : 'current-password'} required /></Field>
        {create && <Field label={setup ? 'Setup code' : 'Invitation code'}><input name="token" required autoComplete="off" /></Field>}
      </Form>
      {!setup && <button className="link" onClick={() => setJoining(!joining)}>{joining ? 'Back to sign in' : 'I have an invitation'}</button>}
    </section>
  </div>;
}

function Message() {
  return <MessagePrimitive.Root className="message"><MessagePrimitive.Parts /></MessagePrimitive.Root>;
}
const messageComponents = { UserMessage: Message, AssistantMessage: Message };
const toMessage = (message) => ({
  id: message.id, role: message.role, createdAt: new Date(message.time),
  content: [{ type: 'text', text: message.author + '\n' + message.content }],
});

function Chat({ messages, send }) {
  const [error, setError] = useState('');
  const runtime = useExternalStoreRuntime({
    messages, convertMessage: toMessage, onNew: async (message) => {
      const text = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      try { await send(text); setError(''); }
      catch (problem) { setError(problem.message); throw problem; }
    },
  });
  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="thread">
      <ThreadPrimitive.Viewport className="messages">
        {!messages.length && <p className="muted">Start a conversation with your team.</p>}
        <ThreadPrimitive.Messages components={messageComponents} />
      </ThreadPrimitive.Viewport>
      {error && <p className="error" role="alert">{error}</p>}
      <ComposerPrimitive.Root className="composer">
        <ComposerPrimitive.Input placeholder="Write a message…" aria-label="Message" />
        <ComposerPrimitive.Send className="primary">Send</ComposerPrimitive.Send>
      </ComposerPrimitive.Root>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}

function App() {
  const [boot, setBoot] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [page, setPage] = useState(location.hash.slice(1) || 'board');
  const [modal, setModal] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/bootstrap').then(setBoot).catch((problem) => setError(problem.message));
    const changed = () => { setPage(location.hash.slice(1) || 'board'); setError(''); };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);

  async function refresh() {
    try { setWorkspace(await api('/workspace')); }
    catch (problem) {
      if (problem.status === 401) { setBoot({ setup: false, user: null }); setWorkspace(null); }
      else setError(problem.message);
    }
  }
  useEffect(() => {
    if (!boot?.user) return;
    void refresh();
    const off = listen(null, refresh);
    const timer = setInterval(refresh, 15000);
    return () => { off(); clearInterval(timer); };
  }, [boot?.user]);

  function action(fn) {
    return async (...args) => {
      setError('');
      try { await fn(...args); await refresh(); }
      catch (problem) { setError(problem.message); }
    };
  }

  const go = (name) => { location.hash = name; };
  if (!boot) return <div className="auth"><Brand /><p role="status">{error || 'Connecting to your workspace…'}</p></div>;
  if (!boot.user) return <Auth setup={boot.setup} onLogin={(user) => setBoot({ setup: false, user })} />;
  if (!workspace) return <div className="auth"><Brand /><p role="status">{error || 'Opening workspace…'}</p></div>;

  const room = workspace.rooms.find((item) => item.id === page);
  const visibleWorkers = workspace.workers.filter((worker) => !worker.revoked);
  return <div className="shell">
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Workspace">
        {Object.entries(label).map(([key, value]) => <a key={key} className={page === key ? 'active' : ''} href={'#' + key}>
          <span aria-hidden="true">{glyph[key]}</span>{value}
        </a>)}
      </nav>
      <div className="nav-heading">RECENT WORK <button title="Create work" aria-label="Create work" onClick={() => setModal('room')}>+</button></div>
      <nav aria-label="Recent work">
        {[...workspace.rooms].reverse().slice(0, 8).map((item) => <a key={item.id} className={item.id === page ? 'active' : ''} href={'#' + item.id}>
          <span aria-hidden="true">{glyph[item.kind]}</span><span className="truncate">{item.title}</span>
        </a>)}
      </nav>
      <footer><div className="avatar">{boot.user.name[0]?.toUpperCase()}</div><div><strong>{boot.user.name}</strong><small>{boot.user.role === 'admin' ? 'Administrator' : 'Member'}</small></div>
        <button aria-label="Sign out" title="Sign out" onClick={action(async () => {
          await api('/logout', {}); setBoot({ setup: false, user: null }); setWorkspace(null);
        })}>⎋</button></footer>
    </aside>
    <main>
      <header className="topbar"><span>Workspace <span className="slash">/</span> {room?.title || label[page] || 'Overview'}</span>
        <Badge status="running">● {visibleWorkers.filter((worker) => worker.online).length} online</Badge>
      </header>
      <div className="page">
        {error && <p className="error" role="alert">{error}</p>}
        {room ? <Room key={room.id} room={room} workers={visibleWorkers} user={boot.user} /> :
          page === 'workers' ? <Workers workers={visibleWorkers} user={boot.user} open={() => setModal('worker')} action={action} /> :
          page === 'repos' ? <><PageHead title="Repositories" description="GitHub repositories available to this workspace." action="Add repository" open={() => setModal('repo')} />
            <section className="panel list">{workspace.repos.map((repo) => <div className="list-row" key={repo.id}><strong>{repo.name}</strong><a href={repo.url} target="_blank" rel="noreferrer">GitHub ↗</a></div>)}
              {!workspace.repos.length && <Empty text="Add your first repository to create a plan or connect a worker." />}</section></> :
          page === 'settings' ? <Settings workspace={workspace} refresh={refresh} invite={() => setModal('invite')} /> :
          <Overview workspace={workspace} open={() => setModal('room')} />}
      </div>
    </main>
    {modal === 'repo' && <Modal title="Add repository" close={() => setModal(null)}><Form label="Add repository" submit={async (data) => {
      await api('/repos', data); setModal(null); await refresh();
    }}><Field label="GitHub owner/name"><input name="repo" required placeholder="team/project" /></Field></Form></Modal>}
    {modal === 'room' && <NewRoom repos={workspace.repos} close={() => setModal(null)} goRepo={() => setModal('repo')} create={async (data) => {
      const value = await api('/rooms', data); await refresh(); setModal(null); go(value.id);
    }} />}
    {modal === 'worker' && <Pair repos={workspace.repos} user={boot.user} close={() => setModal(null)} goRepo={() => setModal('repo')} />}
    {modal === 'invite' && <Invite close={() => setModal(null)} />}
  </div>;
}

function PageHead({ title, description, action, open }) {
  return <div className="page-head"><div><h1>{title}</h1>{description && <p className="muted">{description}</p>}</div>
    {action && <button className="primary" onClick={open}>{action}</button>}</div>;
}

function Empty({ text }) {
  return <div className="empty muted">{text}</div>;
}

function Overview({ workspace, open }) {
  const [filter, setFilter] = useState('all');
  const rooms = [...workspace.rooms].reverse();
  const runs = rooms.flatMap((room) => room.runs);
  const active = runs.filter((run) => run.status === 'active');
  const visible = rooms.filter((room) => filter === 'all' || room.kind === filter);
  return <>
    <PageHead title="Control plane" description="Plan together and keep track of every agent session." action="+ New work" open={open} />
    <div className="metrics">
      {[[active.length, 'Active runs'], [rooms.filter((room) => room.kind === 'plan').length, 'Plans'],
        [workspace.workers.filter((worker) => worker.online).length, 'Workers online'],
        [active.reduce((sum, run) => sum + run.attention, 0), 'Needs attention']].map(([count, title]) =>
        <div className="metric panel" key={title}><span>{title}</span><strong>{count}</strong></div>)}
    </div>
    <section className="panel work-table">
      <div className="section-head"><h2>Work</h2><div className="tabs" aria-label="Filter work">{[['all', 'All'], ['plan', 'Plans'], ['session', 'Sessions']].map(([key, text]) =>
        <button key={key} className={filter === key ? 'selected' : ''} onClick={() => setFilter(key)}>{text}</button>)}</div></div>
      {visible.length ? <div className="table-wrap"><table><thead><tr><th>Work item</th><th>Repository</th><th>Status</th><th>Accepted</th></tr></thead><tbody>
        {visible.map((room) => {
          const run = room.runs.at(-1);
          return <tr key={room.id}><td><a href={'#' + room.id}><span className="work-icon" aria-hidden="true">{glyph[room.kind]}</span>{room.title}</a></td>
            <td className="muted mono">{room.repo}</td><td><Badge status={run?.attention ? 'review' : run?.status || 'Draft'}>{run?.attention ? 'Needs attention' : null}</Badge></td>
            <td className="muted">{run ? run.accepted + ' / ' + run.total : '—'}</td></tr>;
        })}</tbody></table></div> : <Empty text={rooms.length ? 'No items match this filter.' : 'Create a plan to collaborate with your team, or start an independent session.'} />}
    </section>
  </>;
}

function NewRoom({ repos, close, goRepo, create }) {
  const [kind, setKind] = useState('plan');
  return <Modal title="Create work" close={close}>
    {!repos.length ? <><Empty text="Add a repository before creating a plan or session." /><button className="primary" onClick={goRepo}>Add repository</button></> :
      <Form label={kind === 'plan' ? 'Create plan' : 'Create session'} submit={(data) => create({ ...data, kind })}>
        <Field label="Type"><select value={kind} onChange={(event) => setKind(event.target.value)}><option value="plan">Collaborative plan</option><option value="session">Independent session</option></select></Field>
        <Field label="Title"><input name="title" required maxLength={150} /></Field>
        <Field label="Repository"><select name="repo">{repos.map((repo) => <option key={repo.id}>{repo.id}</option>)}</select></Field>
        {kind === 'session' && <Field label="Objective"><textarea name="prompt" required rows="4" /></Field>}
      </Form>}
  </Modal>;
}

function Workers({ workers, user, open, action }) {
  return <>
    <PageHead title="Workers" description="Connect your agent sessions and persistent runners." action="+ Connect worker" open={open} />
    <div className="cards">{workers.map((worker) => <article className="panel worker-card" key={worker.id}>
      <div className="section-head"><h2>{worker.name}</h2><Badge status={worker.online ? 'running' : 'Offline'}>{worker.online ? 'Online' : 'Offline'}</Badge></div>
      <p>{worker.kind === 'session' ? 'Local session' : 'Persistent worker'}</p>
      <p className="muted mono">{worker.repos.join(', ')}</p><p className="muted">{worker.capabilities.join(' · ')}</p>
      {(worker.owner === user.id || user.role === 'admin') && <div className="form-actions">
        <button onClick={action(() => api('/workers/' + worker.id, { auto: !worker.auto }))}>{worker.auto ? 'Disable auto pickup' : 'Enable auto pickup'}</button>
        <button className="danger" onClick={() => {
          if (window.confirm('Revoke this worker’s credential?')) void action(() => api('/workers/' + worker.id, { revoke: true }))();
        }}>Revoke</button>
      </div>}
    </article>)}</div>
    {!workers.length && <section className="panel"><Empty text="No workers connected. Connect a local session or a persistent nanocode worker." /></section>}
  </>;
}

function Copy({ value }) {
  const [message, setMessage] = useState('');
  return <><textarea aria-label="Copyable credential instructions" className="mono" readOnly rows="7" value={value} onFocus={(event) => event.currentTarget.select()} />
    <div className="form-actions"><button className="primary" onClick={async () => {
      try { await navigator.clipboard.writeText(value); setMessage('Copied'); }
      catch { setMessage('Select the text above to copy it.'); }
    }}>Copy</button><span role="status">{message}</span></div></>;
}

function Pair({ repos, user, close, goRepo }) {
  const [result, setResult] = useState(null);
  return <Modal title="Connect a worker" close={close}>
    {result ? <><p className="muted">This registration code expires at {age(result.expiresAt)} and can be used once.</p><Copy value={result.text} /></> :
      !repos.length ? <><p>Add a repository first.</p><button onClick={goRepo}>Add repository</button></> :
      <Form label="Generate registration prompt" submit={async (data) => {
        const selected = repos.filter((_, index) => data['repo-' + index]).map((repo) => repo.id);
        const issued = await api('/workers/pair', { repos: selected, auto: !!data.auto, kind: data.kind, verifier: !!data.verifier, publisher: !!data.publisher });
        const settings = { token: issued.token, name: data.name, auto: !!data.auto, capabilities: ['plan', 'execute', 'integrate', ...(data.verifier ? ['verify'] : []), ...(data.publisher ? ['publish'] : [])] };
        const text = data.kind === 'persistent' ?
          'Set HH_WORKER_TOKEN=' + issued.token + ' and HH_WORKER_NAME=' + data.name + ' for the worker profile. See the deployment README.' :
          'Register this session as my Helping Hands worker. Use the optional Helping Hands MCP tools if configured, or POST the JSON below to ' + location.origin +
          '/api/worker/register. Keep the returned credential private. Follow my local steering and only work on tasks I authorize. Use Bearer authentication for subsequent calls. See ' +
          location.origin + '/worker-protocol for available operations.\n\n' + JSON.stringify(settings, null, 2);
        setResult({ ...issued, text });
      }}>
        <Field label="Worker name"><input name="name" required maxLength="100" placeholder="My local coding session" /></Field>
        <Field label="Type"><select name="kind"><option value="session">Existing agent session</option><option value="persistent">Persistent worker</option></select></Field>
        <fieldset><legend>Allowed repositories</legend>{repos.map((repo, index) => <label className="check" key={repo.id}><input name={'repo-' + index} type="checkbox" defaultChecked={repos.length === 1} />{repo.id}</label>)}</fieldset>
        <label className="check"><input name="auto" type="checkbox" /> Allow automatic pickup</label>
        {user.role === 'admin' && <label className="check"><input name="verifier" type="checkbox" /> Trust this worker to verify acceptance checks</label>}
        {user.role === 'admin' && <label className="check"><input name="publisher" type="checkbox" />Allow this worker to open review pull requests on request</label>}
      </Form>}
  </Modal>;
}

function Invite({ close }) {
  const [token, setToken] = useState('');
  return <Modal title="Invite a member" close={close}>
    {token ? <><p>Share this code with the invited person. It expires in 48 hours.</p><Copy value={token} /></> :
      <Form label="Create invitation" submit={async (data) => setToken((await api('/invites', data)).token)}>
        <Field label="Email address"><input name="email" type="email" required /></Field>
      </Form>}
  </Modal>;
}

function Settings({ workspace, refresh, invite }) {
  const admin = workspace.user.role === 'admin';
  return <>
    <PageHead title="Settings" description="Manage access and approval policy." action={admin ? 'Invite member' : null} open={invite} />
    <section className="panel padded"><h2>Run authorization</h2>
      {admin ? <Form submit={async (data) => { await api('/settings', data); await refresh(); }}>
        <Field label="Who can approve and control work?"><select name="authorization" defaultValue={workspace.settings.authorization}>
          <option value="member">Any workspace member</option><option value="owner">Run owner or administrator</option>
        </select></Field>
      </Form> : <p>{workspace.settings.authorization === 'member' ? 'Any workspace member' : 'Run owner or administrator'}</p>}
    </section>
  </>;
}

function Room({ room, workers }) {
  const [detail, setDetail] = useState(null);
  const [tab, setTab] = useState(room.kind === 'plan' ? 'plan' : 'runs');
  const [selectedRun, setSelectedRun] = useState('');
  const [modal, setModal] = useState(null);
  const [error, setError] = useState('');
  const path = '/rooms/' + room.id;

  async function refresh() {
    try { setDetail(await api(path)); }
    catch (problem) { setError(problem.message); }
  }

  useEffect(() => {
    void refresh();
    return listen(room.id, ({ topic }) => { if (topic !== 'draft') void refresh(); });
  }, [room.id]);

  if (!detail) return <p role="status">{error || 'Opening work…'}</p>;
  const tabs = room.kind === 'plan' ? [['plan', 'Plan & conversation'], ['runs', 'Implementation']] :
    [['runs', 'Execution'], ['chat', 'Conversation']];
  const run = detail.runs.find((item) => item.id === selectedRun) || detail.runs.at(-1);
  const available = workers.filter((worker) => worker.repos.includes(room.repo));
  const send = async (text, task) => { await api(path + '/message', { text, task }); await refresh(); };
  return <>
    <PageHead title={room.title} description={room.repo + (room.kind === 'plan' ? ' · Collaborative plan' : ' · Independent session')}
      action={room.kind === 'session' ? 'Start session' : null} open={() => setModal('launch')} />
    <div className="room-nav"><div className="tabs room-tabs" aria-label="Room views">{tabs.map(([key, name]) =>
      <button key={key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)}>{name}</button>)}</div>
      {!!detail.presence?.length && <span className="muted" title={detail.presence.join(', ')}>{detail.presence.length} here</span>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {tab === 'plan' && <Planning room={detail.room} messages={detail.messages.filter((item) => !item.task)} send={send}
      workers={available} launch={(next) => { setSelectedRun(next.id); setTab('runs'); void refresh(); }} />}
    {tab === 'chat' && <section className="panel padded"><h2>Conversation</h2><Chat messages={detail.messages.filter((item) => !item.task)} send={send} /></section>}
    {tab === 'runs' && <>
      {detail.runs.length > 1 && <Field label="Run"><select value={run?.id} onChange={(event) => setSelectedRun(event.target.value)}>
        {[...detail.runs].reverse().map((item) => <option key={item.id} value={item.id}>{date(item.createdAt)} · {names[item.status]}</option>)}
      </select></Field>}
      {run ? <Run key={run.id} run={run} workers={available} detail={detail} send={send} refresh={refresh} /> :
        <section className="panel"><Empty text={room.kind === 'plan' ? 'Approve a plan and its task graph to start implementation.' : room.prompt} /></section>}
    </>}
    {modal === 'launch' && <Launch room={room} close={() => setModal(null)} submit={async (data) => {
      const next = await api(path + '/run', data); setModal(null); setSelectedRun(next.id); setTab('runs'); await refresh();
    }} />}
  </>;
}

function Planning({ room, messages, send, workers, launch }) {
  const draft = useDraft(room.id);
  const [modal, setModal] = useState(null);
  const [edit, setEdit] = useState(null);
  const allowed = workers.filter((worker) => worker.capabilities.includes('plan'));
  const active = ['queued', 'active'].includes(room.facilitator?.status);
  return <>
    <div className="planning-grid">
      <section className="panel padded">
        <div className="section-head"><h2>Working plan</h2><span className="muted" role="status">{draft.status}</span></div>
        <textarea className="plan-text" aria-label="Working plan Markdown" placeholder="Write the objective, design, and acceptance criteria…" value={draft.plan}
          onChange={(event) => draft.control.current?.setPlan(event.target.value)} />
        <div className="section-head"><h2>Task graph</h2><button onClick={() => setEdit({})}>+ Add task</button></div>
        {!draft.tasks.length && <Empty text="Add tasks or ask a facilitator to propose a breakdown." />}
        {draft.tasks.map((task) => task && <div className="draft-task" key={task.key}>
          <div><strong>{task.title}</strong><small className="muted mono">{task.key}{task.needs?.length ? ' · after ' + task.needs.join(', ') : ''}</small></div>
          <button onClick={() => setEdit(task)}>Edit</button>
          <button aria-label={'Remove ' + task.title} onClick={() => draft.control.current?.removeTask(task.key)}>×</button>
        </div>)}
        <div className="form-actions"><button className="primary" disabled={!draft.plan.trim() || !draft.tasks.length}
          onClick={async () => {
            try { await draft.control.current.flush(); setModal('launch'); }
            catch { /* The draft status displays the synchronization error. */ }
          }}>Review and launch</button></div>
      </section>
      <section className="panel padded">
        <div className="section-head"><h2>Conversation</h2><button disabled={!allowed.length || active} onClick={() => setModal('facilitator')}>
          {active ? 'Facilitator working' : 'Ask facilitator'}</button></div>
        {active && <Form label="Cancel facilitation" submit={() => api('/rooms/' + room.id + '/facilitate', { cancel: true })} />}
        <Chat messages={messages} send={send} />
      </section>
    </div>
    {edit && <TaskEditor task={edit} close={() => setEdit(null)} save={(task) => {
      if (!edit.key && draft.tasks.some((item) => item.key === task.key)) throw Error('That task key already exists.');
      draft.control.current?.setTask(task); setEdit(null);
    }} />}
    {modal === 'facilitator' && <Modal title="Ask a facilitator" close={() => setModal(null)}>
      <Form label="Request facilitation" submit={async (data) => {
        await draft.control.current.flush();
        await api('/rooms/' + room.id + '/facilitate', data);
        setModal(null);
      }}>
        <Field label="Worker"><select name="worker">{allowed.map((worker) => <option key={worker.id} value={worker.id}>{worker.name}</option>)}</select></Field>
        <Field label="Request"><textarea name="prompt" required defaultValue="Ask one focused question about the plan, explain why it matters, and update the draft with settled decisions." rows="4" /></Field>
      </Form>
    </Modal>}
    {modal === 'launch' && <Launch room={room} draft={draft} close={() => setModal(null)} submit={async (data) => {
      if (await draft.control.current.flush() !== draft.revision) {
        throw Error('The draft has changed. Close this dialog and review the latest draft.');
      }
      const next = await api('/rooms/' + room.id + '/run', { ...data, revision: draft.revision });
      setModal(null); launch(next);
    }} />}
  </>;
}

const csv = (text) => (text || '').split(',').map((value) => value.trim()).filter(Boolean);

function TaskEditor({ task, close, save }) {
  return <Modal title={task.key ? 'Edit task' : 'Add task'} close={close}>
    <Form label="Save task" submit={(data) => save({
      key: data.key, title: data.title, prompt: data.prompt, needs: csv(data.needs), paths: csv(data.paths),
      checks: parseChecks(data.checks), review: !!data.review,
    })}>
      <Field label="Task key"><input name="key" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" maxLength="50" defaultValue={task.key} readOnly={!!task.key} placeholder="api" /></Field>
      <Field label="Title"><input name="title" defaultValue={task.title} required maxLength="150" /></Field>
      <Field label="Instructions"><textarea name="prompt" defaultValue={task.prompt} required rows="4" /></Field>
      <Field label="Dependency keys (comma separated)"><input name="needs" defaultValue={task.needs?.join(', ')} /></Field>
      <Field label="File scope (comma separated)"><input name="paths" defaultValue={task.paths?.join(', ')} placeholder="src/api, tests/api" /></Field>
      <Field label="Acceptance checks"><input name="checks" className="mono" defaultValue={task.checks?.length ? JSON.stringify(task.checks) : ''} placeholder='[["npm","test"]]' /></Field>
      <label className="check"><input type="checkbox" name="review" defaultChecked={task.review} />Require human review after checks pass</label>
    </Form>
  </Modal>;
}

function Launch({ room, draft, close, submit }) {
  const [reviewed] = useState(() => draft ? { revision: draft.revision, plan: draft.plan, tasks: draft.tasks } : null);
  return <Modal title={reviewed ? 'Approve and launch plan' : 'Start independent session'} close={close}>
    {reviewed && <details open><summary>Draft revision {reviewed.revision} · {reviewed.tasks.length} tasks</summary>
      <pre>{reviewed.plan}</pre>{reviewed.tasks.map((task) => <details key={task.key}>
        <summary>{task.title}{task.needs?.length ? ' · after ' + task.needs.join(', ') : ''}</summary>
        <p className="prose">{task.prompt}</p>
        {!!task.paths?.length && <p className="muted">Scope · {task.paths.join(', ')}</p>}
        {!!task.checks?.length && <pre>{JSON.stringify(task.checks, null, 2)}</pre>}
      </details>)}
    </details>}
    <Form label={reviewed ? 'Approve and launch' : 'Launch session'} submit={(data) => {
      if (reviewed && (reviewed.revision !== draft.revision || reviewed.plan !== draft.plan ||
        JSON.stringify(reviewed.tasks) !== JSON.stringify(draft.tasks))) throw Error('Reopen this dialog to review the latest draft.');
      return submit({ ...data, ...(reviewed ? { integrationChecks: parseChecks(data.checks) } : { checks: parseChecks(data.checks), paths: csv(data.paths) }) });
    }}>
      <Field label="Base commit SHA"><input name="base" required pattern="[a-f0-9]{40}" placeholder="40-character Git commit SHA" className="mono" /></Field>
      <Field label={reviewed ? 'Integration checks' : 'Acceptance checks'}><input name="checks" className="mono" placeholder='[["npm","test"]]' /></Field>
      {!reviewed && <Field label="File scope (comma separated)"><input name="paths" placeholder="src/api, tests/api" /></Field>}
      <Field label="On worker disconnect"><select name="disconnect"><option value="wait">Wait for the worker</option><option value="replace">Queue a replacement</option></select></Field>
      <Field label="Local steering"><select name="steering"><option value="boundaries">Review material deviations</option><option value="local">Follow local instructions and report deviations</option></select></Field>
    </Form>
  </Modal>;
}

function Run({ run, workers, detail, send, refresh }) {
  const [key, setKey] = useState(run.tasks[0]?.id);
  const [error, setError] = useState('');
  const task = run.tasks.find((item) => item.id === key);
  async function act(path, data) {
    setError('');
    try { await api(path, data); await refresh(); }
    catch (problem) { setError(problem.message); throw problem; }
  }
  return <>
    <section className="panel padded run-summary">
      <div className="section-head"><h2>Implementation</h2><div className="inline-actions"><Badge status={run.status} />
        {['active', 'paused'].includes(run.status) && <button onClick={() => void act('/runs/' + run.id + '/control', {
          action: run.status === 'paused' ? 'resume' : 'pause',
        }).catch(() => {})}>{run.status === 'paused' ? 'Resume dispatch' : 'Pause dispatch'}</button>}</div></div>
      <p className="muted">Approved by {run.approval.actorName} · {date(run.approval.time)} · <code>{run.approval.base.slice(0, 12)}</code></p>
      <details><summary>Approved plan and checks</summary><pre>{run.approval.plan}</pre>
        {run.tasks.map((item) => <details key={item.id}><summary>{item.title}</summary><pre>{item.prompt}</pre>
          {!!item.checks.length && <pre>{JSON.stringify(item.checks, null, 2)}</pre>}</details>)}</details>
      {!!run.overlap.length && <div className="notice" role="status"><strong>Possible overlap</strong>
        {run.overlap.map((item) => <p key={item.run}><a href={'#' + item.room}>{item.title}</a> · {item.paths.join(', ')}</p>)}
      </div>}
      {run.pullRequest && <p><a href={run.pullRequest} target="_blank" rel="noreferrer">Open review pull request ↗</a></p>}
      {run.status === 'completed' && !run.pullRequest && !run.tasks.some((item) => item.kind === 'publish') &&
        workers.some((item) => item.capabilities.includes('publish')) && <div className="form-actions">
          <button className="primary" onClick={() => void act('/runs/' + run.id + '/pull-request', { publish: true }).catch(() => {})}>Open draft pull request</button>
        </div>}
      {run.status === 'completed' && !run.pullRequest && <details><summary>Link an existing pull request</summary><Form label="Record pull request" submit={(data) => act('/runs/' + run.id + '/pull-request', data)}>
        <Field label="Review pull request URL"><input name="url" type="url" required placeholder={'https://github.com/' + run.repo + '/pull/123'} /></Field>
      </Form></details>}
    </section>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="run-grid">
      <section className="panel padded"><h2>Task graph</h2>
        {run.tasks.map((item) => <button key={item.id} className={'node ' + (key === item.id ? 'selected' : '')} onClick={() => setKey(item.id)}>
          <span><strong>{item.title}</strong><small>{item.needs.length ? 'After ' + item.needs.join(', ') : 'No dependencies'}</small></span>
          <Badge status={item.status}>{item.phase === 'verify' && item.status === 'queued' ? 'Awaiting verifier' : null}</Badge>
        </button>)}
      </section>
      {task && <Inspector key={task.id} task={task} workers={workers} detail={detail} send={send} act={act} />}
    </div>
  </>;
}

function Inspector({ task, workers, detail, send, act }) {
  const path = '/tasks/' + task.id;
  const worker = workers.find((item) => item.id === task.attempt?.worker);
  const active = ['running', 'disconnected'].includes(task.status);
  const capable = workers.filter((item) => item.capabilities.includes(task.kind === 'publish' ? 'publish' : task.phase === 'verify' ? 'verify' : task.kind === 'integration' ? 'integrate' : 'execute'));
  const events = detail.activity.filter(({ data }) => data.task === task.id);
  const context = events.findLast(({ data }) => data.type === 'context' && (!task.attempt || data.attempt === task.attempt.id))?.data.context;
  const commands = detail.commands.filter((item) => item.task === task.id);
  const [instruction, setInstruction] = useState('steer');
  return <section className="panel padded">
    <div className="section-head"><h2>{task.title}</h2><Badge status={task.status} /></div>
    <p className="prose">{task.prompt}</p>
    {worker && <p className="muted">Worker · {worker.name}</p>}
    {task.deviation && <p className="notice">Reported deviation · {task.deviation}</p>}
    {task.failure && <details><summary>Last failure · {task.repairs} repair attempts queued</summary><pre>{task.failure}</pre></details>}
    {task.result && <details><summary>Submitted commit · {task.result.commit.slice(0, 12)}</summary><pre>{task.result.summary}</pre>
      <code>{task.result.branch}</code>{task.result.verified?.checks.map((check, i) => <details key={i}><summary>{check.argv.join(' ')} · Passed</summary><pre>{check.output}</pre></details>)}
    </details>}
    {task.status === 'queued' && !!capable.length && <Form label="Assign worker" submit={(data) => act(path, { action: 'assign', ...data })}>
      <Field label="Available workers"><select name="worker" defaultValue={task.assignment ?? capable[0].id}>{capable.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
    </Form>}
    {task.status === 'review' && <Form label="Accept result" submit={() => act(path, { action: 'accept' })} />}
    {['blocked', 'disconnected'].includes(task.status) && <Form label="Queue new attempt" submit={() => act(path, { action: 'retry' })} />}
    {active && <Form label="Send instruction" submit={(data) => act(path + '/command', { ...data, type: instruction })}>
      <Field label="Instruction type"><select value={instruction} onChange={(event) => setInstruction(event.target.value)}>
        <option value="steer">Steer</option><option value="stop">Request stop</option>
        {worker?.capabilities.includes('compact') && <option value="compact">Compact context</option>}
        {worker?.capabilities.includes('context-add') && <option value="context-add">Add context</option>}
        {worker?.capabilities.includes('context-remove') && <option value="context-remove">Remove context</option>}
      </select></Field>
      {!['stop', 'compact'].includes(instruction) && <Field label="Instruction"><input name="text" required /></Field>}
    </Form>}
    {active && <button className="danger" onClick={() => {
      if (window.confirm('Cancel this task? Tasks that depend on it will remain queued.')) void act(path, { action: 'cancel' }).catch(() => {});
    }}>Cancel task</button>}
    <h3>Context</h3>
    {context ? <div className="context"><div className="section-head"><span>{context.used.toLocaleString()} / {context.limit.toLocaleString()} tokens</span><Badge status={context.source} /></div>
      <meter aria-label="Context tokens used" value={Math.min(context.used, context.limit)} max={context.limit} />
      {context.entries.map((entry, i) => <div className="list-row" key={i}><span>{entry.label}</span><span>{entry.tokens?.toLocaleString() ?? '—'}</span></div>)}
    </div> : <p className="muted">Context telemetry is unavailable for this attempt.</p>}
    {!!commands.length && <><h3>Instructions</h3>{commands.map((item) => <div className="list-row" key={item.id}><span>{item.text || item.type} <small className="muted">{item.receipt}</small></span><Badge status={item.status} /></div>)}</>}
    <h3>Activity</h3>
    {events.length ? <ol className="activity">{events.map(({ seq, time, data }) => <li key={seq}><time>{new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
      <div><strong>{data.worker} · {data.type}</strong>{data.text && <p>{data.text}</p>}</div></li>)}</ol> : <p className="muted">No activity reported.</p>}
    <h3>Task conversation</h3>
    <Chat messages={detail.messages.filter((item) => item.task === task.id)} send={(text) => send(text, task.id)} />
  </section>;
}

createRoot(document.getElementById('root')).render(<App />);
