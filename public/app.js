const byId = (id) => document.getElementById(id);
const dialog = byId('dialog');
const views = [...document.querySelectorAll('.view')];
const navigation = [...document.querySelectorAll('[data-view]')];
const filters = [...document.querySelectorAll('[data-filter]')];
const inspectorLayout = window.matchMedia('(min-width: 1120px)');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const activityTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const activityLevels = { info: 'Info', warning: 'Warning', error: 'Error' };
const activitySources = { server: 'Server', dashboard: 'Dashboard', apps: 'Apps', mcp: 'MCP' };

let user = null;
let apps = [];
let filter = 'all';
let activeView = 'apps';
let selectedAppSlug = null;
let gateStep = 'loading';
let dialogTask;
let dialogBusy = false;
let toastTimer;
let activityRequest;
let activitySearchTimer;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(text, callback, className = '') {
  const button = element('button', text, `button ${className}`.trim());
  button.type = 'button';
  button.addEventListener('click', callback);
  return button;
}

function field(label, control) {
  const wrapper = element('label', label);
  wrapper.append(control);
  return wrapper;
}

function input(type, properties) {
  return Object.assign(element('input'), { type, ...properties });
}

function setPasswordVisibility(wrapper, visible) {
  const password = wrapper.querySelector('input');
  const toggle = wrapper.querySelector('button');
  const retainCaret = document.activeElement === password;
  const { selectionStart, selectionEnd, selectionDirection } = password;
  password.type = visible ? 'text' : 'password';
  if (retainCaret) password.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  const name = `${visible ? 'Hide' : 'Show'} ${wrapper.querySelector('label').textContent.trim().toLowerCase()}`;
  toggle.setAttribute('aria-label', name);
  toggle.title = name;
  toggle.dataset.revealed = String(visible);
}

function passwordField(label) {
  const password = label.querySelector('input');
  password.spellcheck = false;
  password.autocapitalize = 'none';
  password.setAttribute('autocorrect', 'off');

  const wrapper = element('div', undefined, 'password-field');
  if (label.id) {
    wrapper.id = label.id;
    label.removeAttribute('id');
  }
  wrapper.hidden = label.hidden;
  label.hidden = false;
  label.replaceWith(wrapper);

  const eye = element('span', undefined, 'password-eye');
  eye.setAttribute('aria-hidden', 'true');
  eye.append(element('span'));
  const toggle = element('button', undefined, 'password-toggle');
  toggle.type = 'button';
  toggle.append(eye);
  toggle.addEventListener('pointerdown', (event) => {
    if (document.activeElement === password) event.preventDefault();
  });
  toggle.addEventListener('click', () => setPasswordVisibility(wrapper, password.type === 'password'));
  wrapper.append(label, toggle);
  setPasswordVisibility(wrapper, false);
  return wrapper;
}

function maskPasswordFields(container) {
  for (const password of container.querySelectorAll('.password-field input[type=text]')) {
    setPasswordVisibility(password.closest('.password-field'), false);
  }
}

function feedback(node, message = '', kind = '') {
  node.textContent = message;
  node.classList.toggle('error', kind === 'error');
  node.classList.toggle('success', kind === 'success');
}

function notify(message, error = false) {
  const toast = byId('toast');
  clearTimeout(toastTimer);
  toast.hidden = false;
  feedback(toast, message, error ? 'error' : '');
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 7000 : 4300);
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(path, method = 'GET', body, signal) {
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-WebCat-Request'] = '1';
  if (body !== undefined && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(`/api${path}`, { method, headers, body, signal });
  const type = response.headers.get('Content-Type') || '';
  const payload = response.status !== 204 && type.includes('json') ? await response.json() : undefined;
  if (!response.ok) throw new RequestError(response.status, payload?.error || `WebCat returned an error (${response.status}).`);
  return payload;
}

function displayError(node, error) {
  if (error.status === 401 && user) {
    showGate(false, 'Your session ended. Sign in to continue.');
    return;
  }
  feedback(node, error instanceof TypeError ? 'Could not connect to WebCat. Try again.' : error.message, 'error');
}

function values(form) {
  return Object.fromEntries(new FormData(form));
}

function initials(name) {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length) return 'W';
  return [...words[0]].slice(0, 1).join('').toUpperCase();
}

function showGate(setup, message = '', step = setup ? 'welcome' : 'signin') {
  user = null;
  apps = [];
  clearSecrets();
  if (dialog.open) dialog.close();
  dialogTask = undefined;
  byId('dialog-fields').replaceChildren();
  byId('app-list').replaceChildren();
  renderAppInspector(null);
  byId('app-catalog').hidden = true;
  byId('app-toolbar').hidden = true;
  byId('app-empty').hidden = true;
  byId('connection-content').hidden = true;
  byId('token-list').replaceChildren();
  byId('user-list').replaceChildren();
  clearActivity();
  byId('activity-filters').reset();
  byId('password-form').reset();
  byId('token-form').reset();
  byId('workspace').hidden = true;
  byId('gate').hidden = false;
  showGateStep(step, message);
}

function showGateStep(step, message = '') {
  gateStep = step;
  byId('gate').dataset.step = step;
  const setup = step === 'setup';
  const signingIn = step === 'signin';
  const firstRestore = step === 'restore';
  const form = byId('signin');
  form.hidden = !setup && !signingIn;
  byId('welcome-actions').hidden = step !== 'welcome';
  byId('first-restore').hidden = !firstRestore;
  byId('back-welcome').hidden = !setup && !firstRestore;
  byId('retry-session').hidden = true;
  form.reset();
  byId('first-restore').reset();
  form.elements.password.autocomplete = setup ? 'new-password' : 'current-password';
  form.elements.password.minLength = setup ? 12 : 0;
  form.elements.setupKey.disabled = !setup;
  form.elements.setupKey.required = setup;
  byId('setup-key').hidden = !setup;
  const headings = {
    loading: ['Connecting to WebCat', ''],
    unavailable: ['Connection unavailable', ''],
    signin: ['Sign in to WebCat', ''],
    welcome: ['Welcome to WebCat', 'Start a new installation or bring your apps and accounts back from a backup.'],
    setup: ['Set up WebCat', 'Create the Owner account using the setup key from your installation.'],
    restore: ['Restore from Backup', 'Use the setup key from this installation and a WebCat backup ZIP.'],
    restarting: ['Restoring WebCat', 'WebCat will be briefly unavailable while it loads the backup.'],
  };
  byId('gate-title').textContent = headings[step][0];
  byId('gate-description').textContent = headings[step][1];
  byId('signin-action').textContent = setup ? 'Create Owner account' : 'Sign in';
  byId('retry-session').textContent = step === 'restarting' ? 'Check again' : 'Try again';
  feedback(byId('gate-status'), message);
  const target = setup || signingIn ? form.elements.username : firstRestore ? byId('first-restore').elements.setupKey : byId('gate-title');
  target.focus();
}

function showWorkspace(actor) {
  user = actor;
  const isOwner = user.role === 'owner';
  apps = [];
  filter = 'all';
  selectedAppSlug = null;
  byId('app-search').value = '';
  byId('gate').hidden = true;
  byId('workspace').hidden = false;
  byId('toast').hidden = true;
  byId('account-name').textContent = `${user.username} · ${isOwner ? 'Owner' : 'Member'}`;
  byId('user-nav').hidden = !isOwner;
  byId('activity-nav').hidden = !isOwner;
  byId('backup-nav').hidden = !isOwner;
  byId('token-permission-row').hidden = !isOwner;
  byId('token-permission-help').hidden = !isOwner;
  byId('token-form').elements.permission.disabled = !isOwner;
  byId('password-form').reset();
  feedback(byId('password-status'));
  navigate('apps');
}

async function loadSession() {
  showGateStep('loading');
  try {
    const session = await request('/session');
    if (session.user) showWorkspace(session.user);
    else showGate(session.setupRequired);
  } catch (error) {
    showGateStep('unavailable');
    displayError(byId('gate-status'), error);
    byId('retry-session').hidden = false;
  }
}

function navigate(target) {
  if (['users', 'activity', 'backup'].includes(target) && user?.role !== 'owner') return;
  if (target !== 'connections') clearSecrets();
  if (activeView === 'account' && target !== 'account') maskPasswordFields(byId('password-form'));
  if (activeView === 'activity' && target !== 'activity') clearActivity();
  activeView = target;
  byId('app-tools').hidden = target !== 'apps';
  views.forEach((section) => { section.hidden = section.id !== `view-${target}`; });
  navigation.forEach((button) => {
    if (button.dataset.view === target) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (target === 'apps') void loadApps();
  if (target === 'connections') void loadConnections();
  if (target === 'users') void loadUsers();
  if (target === 'activity') void loadActivity();
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${numberFormat.format(bytes)} B`;
  if (bytes < 1048576) return `${numberFormat.format(bytes / 1024)} KB`;
  return `${numberFormat.format(bytes / 1048576)} MB`;
}

function calendarDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateFormat.format(date);
}

function publicUrl(value) {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function appSymbol(app) {
  const symbol = element('span', undefined, 'app-symbol');
  symbol.setAttribute('aria-hidden', 'true');
  symbol.dataset.color = (app.slug.codePointAt(0) || 0) % 5;
  const fallback = element('span', initials(app.name));
  const image = element('img', undefined, 'app-icon-image');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.addEventListener('load', () => {
    symbol.classList.add('has-icon');
    fallback.hidden = true;
  }, { once: true });
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = `/api/apps/${encodeURIComponent(app.slug)}/icon?revision=${encodeURIComponent(app.revision)}`;
  symbol.append(fallback, image);
  return symbol;
}

function appStatus(app) {
  return element('span', app.enabled ? 'Published' : 'Disabled', `app-state${app.enabled ? '' : ' disabled'}`);
}

function externalLink(text, url, className = 'button') {
  return Object.assign(element('a', text, className), { href: url, rel: 'noopener noreferrer', target: '_blank' });
}

function openAppLink(app, address = app.openUrl) {
  const url = app.enabled ? publicUrl(address) ?? publicUrl(app.url) : null;
  if (!url) return null;
  const link = externalLink('Open', url, 'button launch-app');
  link.setAttribute('aria-label', `Open ${app.name} in a new window or tab`);
  return link;
}

function appAction(verb, app, callback, className) {
  const button = action(verb, () => callback(app), className);
  button.setAttribute('aria-label', `${verb} ${app.name}`);
  return button;
}

function appDetails(app, includeOpen = false) {
  const facts = element('dl', undefined, 'app-facts');
  const updated = calendarDate(app.updatedAt);
  const fields = [
    ['Status', appStatus(app)],
    ['Revision', element('span', String(app.revision))],
    ['Owner', element('span', app.owned ? 'You' : app.owner)],
  ];
  if (updated) {
    const date = element('time', updated);
    date.dateTime = app.updatedAt;
    fields.push(['Updated', date]);
  }
  const size = formatSize(app.size);
  if (size) fields.push(['Size', element('span', size)]);
  for (const [label, value] of fields) {
    const fact = element('div');
    const definition = element('dd');
    definition.append(value);
    fact.append(element('dt', label), definition);
    facts.append(fact);
  }

  const controls = element('div', undefined, 'inspector-actions');
  const open = includeOpen ? openAppLink(app) : null;
  if (open) controls.append(open);
  if (app.owned) {
    controls.append(appAction('Update', app, selectPackage), appAction('Manage', app, manageApp));
  } else if (app.canRemove) {
    controls.append(appAction('Remove', app, removeApp, 'danger'));
  }
  return controls.childElementCount ? [facts, controls] : [facts];
}

function syncAppSelection() {
  for (const row of byId('app-list').children) {
    const selected = row.dataset.slug === selectedAppSlug;
    row.dataset.selected = String(selected);
    const button = row.querySelector('.app-select');
    if (inspectorLayout.matches) {
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute('aria-controls', 'app-inspector');
      button.removeAttribute('aria-haspopup');
    } else {
      button.removeAttribute('aria-pressed');
      button.removeAttribute('aria-controls');
      button.setAttribute('aria-haspopup', 'dialog');
    }
  }
}

function renderAppInspector(app) {
  selectedAppSlug = app?.slug ?? null;
  syncAppSelection();
  const inspector = byId('app-inspector');
  inspector.hidden = !app;
  if (!app) {
    inspector.replaceChildren();
    return;
  }
  const heading = element('header', undefined, 'inspector-heading');
  heading.append(appSymbol(app), element('h2', app.name));
  inspector.replaceChildren(heading, ...appDetails(app));
}

function selectApp(app) {
  renderAppInspector(app);
  if (!inspectorLayout.matches) openDialog(app.name, appDetails(app, true));
}

function appRow(app) {
  const row = element('li', undefined, 'app-row');
  row.dataset.slug = app.slug;
  const identity = element('div', undefined, 'app-identity');
  const title = element('h2');
  title.append(action(app.name, () => selectApp(app), 'app-select'));
  const name = element('div', undefined, 'app-name');
  name.append(title, element('p', app.owned ? `You · ${app.slug}` : `${app.owner} · ${app.slug}`, 'app-owner'));
  identity.append(appSymbol(app), name);
  const controls = element('div', undefined, 'app-actions');
  const open = openAppLink(app);
  if (open) controls.append(open);
  else if (app.owned) controls.append(appAction('Manage', app, manageApp));
  else if (app.canRemove) controls.append(appAction('Remove', app, removeApp, 'danger'));
  const shareUrl = app.enabled ? publicUrl(app.url) : null;
  const copyLink = action('Copy link', () => void copyAppLink(shareUrl), 'copy-app-link');
  copyLink.setAttribute('aria-label', `Copy link for ${app.name}`);
  copyLink.disabled = !shareUrl;
  const qr = action('QR', () => showAppQr(app), 'app-qr-button');
  qr.setAttribute('aria-label', `Show QR code for ${app.name}`);
  qr.setAttribute('aria-haspopup', 'dialog');
  qr.title = 'Show QR code';
  qr.disabled = !open;
  controls.append(copyLink, qr);
  const revision = element('span', undefined, 'app-revision');
  revision.append(element('span', 'Revision ', 'sr-only'), String(app.revision));
  row.append(identity, appStatus(app), revision, controls);
  row.addEventListener('click', (event) => {
    if (!event.target.closest('a, button')) selectApp(app);
  });
  return row;
}

function renderApps() {
  const query = byId('app-search').value.trim().toLowerCase();
  const visible = apps.filter((app) => (filter !== 'mine' || app.owned) &&
    `${app.name} ${app.slug} ${app.owner}`.toLowerCase().includes(query));
  byId('app-toolbar').hidden = apps.length === 0;
  filters.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
  byId('app-list').replaceChildren(...visible.map(appRow));
  renderAppInspector(visible.find((app) => app.slug === selectedAppSlug) ?? visible[0]);
  byId('app-catalog').hidden = visible.length === 0;
  byId('app-empty').hidden = visible.length > 0;
  byId('empty-deploy').hidden = Boolean(query);
  if (query) {
    byId('app-empty-title').textContent = 'No matching apps';
    byId('app-empty-message').textContent = 'Try another name or username.';
  } else {
    byId('app-empty-title').textContent = filter === 'mine' ? 'You haven’t deployed any apps' : 'No apps deployed';
    byId('app-empty-message').textContent = 'Upload an HTML file, a ZIP archive, or a built folder.';
  }
}

async function loadApps() {
  const actor = user;
  const status = byId('app-status');
  feedback(status, 'Loading applications…');
  byId('app-list').setAttribute('aria-busy', 'true');
  byId('app-empty').hidden = true;
  try {
    const result = await request('/apps');
    if (user !== actor) return;
    apps = result.apps;
    renderApps();
    feedback(status);
  } catch (error) {
    if (user === actor) displayError(status, error);
  } finally {
    byId('app-list').removeAttribute('aria-busy');
  }
}

function openDialog(title, content, confirm, submit, danger = false) {
  byId('dialog-title').textContent = title;
  byId('dialog-fields').replaceChildren(...content);
  byId('dialog-confirm').textContent = confirm || '';
  byId('dialog-confirm').hidden = !confirm;
  byId('dialog-confirm').className = `button ${danger ? 'danger-fill' : 'primary'}`;
  byId('dialog-cancel').textContent = confirm ? 'Cancel' : 'Close';
  feedback(byId('dialog-status'));
  dialogTask = submit;
  if (!dialog.open) dialog.showModal();
  const focus = byId('dialog-fields').querySelector('input:not([type=checkbox]), select, button, a[href]') || byId('dialog-cancel');
  if (document.activeElement !== focus) focus.focus();
}

function setDialogBusy(busy) {
  dialogBusy = busy;
  byId('dialog-fields').disabled = busy;
  byId('dialog-close').disabled = busy;
  byId('dialog-cancel').disabled = busy;
  byId('dialog-confirm').disabled = busy;
}

function loadAppDialog(title, path, render) {
  const loading = element('p', 'Loading…');
  openDialog(title, [loading]);
  const stillOpen = () => dialog.open && byId('dialog-fields').contains(loading);
  void request(path).then((result) => {
    if (stillOpen()) render(result);
  }).catch((error) => {
    if (!stillOpen()) return;
    loading.remove();
    displayError(byId('dialog-status'), error);
  });
}

function showAppQr(app) {
  const title = `QR code for ${app.name}`;
  loadAppDialog(title, `/apps/${encodeURIComponent(app.slug)}/install`, ({ url, qrUrl }) => {
    const direct = publicUrl(url);
    const imageUrl = typeof qrUrl === 'string' && new URL(qrUrl, window.location.origin);
    if (!direct || !imageUrl || imageUrl.origin !== window.location.origin) throw new Error('WebCat could not load the QR code.');

    const image = element('img', undefined, 'app-qr-image');
    image.alt = `QR code to open ${app.name}`;
    const hostname = new URL(direct).hostname;
    const local = hostname === 'localhost' || hostname.endsWith('.localhost');
    const note = element('p', local
      ? 'This app’s address works on this computer. Configure a hosting domain before scanning from another device.'
      : 'Scan the QR code to open the full app on another device.');
    const install = element('p', 'To install, open the full app and choose Install app or Add to Home Screen if your browser offers it.');
    const controls = element('div', undefined, 'manage-options');
    controls.append(openAppLink(app, direct));
    image.addEventListener('error', () => {
      image.hidden = true;
      note.textContent = 'The QR code could not load. Use Open to launch the full app.';
    }, { once: true });
    image.src = imageUrl.href;
    openDialog(title, [note, image, install, controls]);
  });
}

function selectPackage(app) {
  const packageType = element('select');
  const fileOption = element('option', 'HTML file or ZIP archive');
  fileOption.value = 'file';
  const folderOption = element('option', 'Built folder');
  folderOption.value = 'folder';
  packageType.append(fileOption, folderOption);

  const file = input('file', { required: true, accept: '.html,.htm,.zip' });
  const folder = input('file', { multiple: true, required: true, disabled: true });
  folder.setAttribute('webkitdirectory', '');
  if (!('webkitdirectory' in folder)) folderOption.disabled = true;
  const fileField = field('Package file', file);
  const folderField = field('Choose folder', folder);
  folderField.hidden = true;
  packageType.addEventListener('change', () => {
    const isFolder = packageType.value === 'folder';
    fileField.hidden = isFolder;
    file.disabled = isFolder;
    folderField.hidden = !isFolder;
    folder.disabled = !isFolder;
  });

  openDialog(app ? `Update ${app.name}` : 'Deploy an app', [field('Package type', packageType), fileField, folderField], 'Upload', async () => {
    const isFolder = packageType.value === 'folder';
    const selected = isFolder ? [...folder.files] : [...file.files];
    if (!selected.length) throw new Error('Choose a package to upload.');
    const fileName = selected[0].name;
    if (!isFolder && !/\.(zip|html?)$/i.test(fileName)) throw new Error('Choose an HTML file or ZIP archive.');
    const packageBody = new FormData();
    packageBody.append('kind', isFolder ? 'folder' : /\.zip$/i.test(fileName) ? 'zip' : 'html');
    selected.forEach((item) => packageBody.append('file', item, item.webkitRelativePath || item.name));
    feedback(byId('dialog-status'), 'Uploading and checking the package…');
    const staged = await request('/apps/import', 'POST', packageBody);
    return () => configureDeployment(app, staged, isFolder ? selected[0].webkitRelativePath.split('/')[0] : fileName.replace(/\.[^.]+$/, ''));
  });
}

function configureDeployment(app, staged, suggestedName) {
  const name = input('text', { value: (staged.name || suggestedName || '').slice(0, 100), maxLength: 100, required: true });
  const slug = input('text', { maxLength: 63, pattern: '[a-z0-9]+(?:-[a-z0-9]+)*', placeholder: 'Generated from app name', autoCapitalize: 'off', spellcheck: false });
  const spa = input('checkbox', { checked: app?.spa || false });
  const spaLabel = element('label', undefined, 'checkbox');
  spaLabel.append(spa, element('span', 'Use single-page app routing'));
  const entry = element('select');
  for (const path of staged.entries) {
    const option = element('option', path);
    option.value = path;
    entry.append(option);
  }
  const content = [];
  if (!app) content.push(field('App name', name), field('URL slug', slug));
  if (staged.entries.length > 1) content.push(field('Launch page', entry));
  content.push(spaLabel);
  openDialog(app ? `Publish update for ${app.name}` : 'Publish app', content, app ? 'Publish update' : 'Publish app', async () => {
    const body = { uploadId: staged.uploadId, spa: spa.checked };
    if (staged.entries.length > 1) body.entry = entry.value;
    if (app) body.expectedRevision = app.revision;
    else {
      body.name = name.value.trim();
      if (!body.name) throw new Error('Enter an app name.');
      if (slug.value) body.slug = slug.value;
    }
    const path = app ? `/apps/${encodeURIComponent(app.slug)}/update` : '/apps';
    await request(path, 'POST', body);
    notify(app ? `Updated ${app.name}.` : `Published ${body.name}.`);
    if (!app) {
      filter = 'all';
      byId('app-search').value = '';
    }
    void loadApps();
  });
}

function confirmDialog(title, description, label, onConfirm, danger = false) {
  openDialog(title, [element('p', description)], label, onConfirm, danger);
}

function manageApp(app) {
  const path = `/apps/${encodeURIComponent(app.slug)}`;
  const actions = element('div', undefined, 'manage-options');
  actions.append(action(app.enabled ? 'Disable app' : 'Enable app', () => {
    const verb = app.enabled ? 'Disable' : 'Enable';
    confirmDialog(`${verb} ${app.name}?`, app.enabled ? 'The app will stop serving its public URL.' : 'The app will become available at its public URL.', `${verb} app`, async () => {
      await request(`${path}/state`, 'POST', { enabled: !app.enabled });
      notify(`${app.name} ${app.enabled ? 'disabled' : 'enabled'}.`);
      void loadApps();
    });
  }));
  actions.append(action('Revision history', () => showRevisionHistory(app)), action('GitHub Actions', () => showGitHubActions(app)));
  if (app.canRemove) actions.append(action('Remove app', () => removeApp(app), 'danger'));
  openDialog(`Manage ${app.name}`, [actions]);
}

function showRevisionHistory(app) {
  const path = `/apps/${encodeURIComponent(app.slug)}/revisions`;
  const title = `Revision history for ${app.name}`;
  loadAppDialog(title, path, ({ revisions }) => {
    const list = element('ul', undefined, 'rows revision-list');
    const expectedRevision = revisions.find(item => item.active)?.revision ?? app.revision;
    for (const item of revisions) {
      const row = element('li');
      const label = element('div', undefined, 'row-label');
      label.append(element('strong', `Revision ${item.revision}`), element('small', formatSize(item.size)));
      row.append(label);
      if (item.active) {
        row.append(element('span', 'Live', 'app-state'));
      } else {
        const makeLive = action('Make live', () => void runDialogTask(async () => {
          const updated = await request(`${path}/${item.revision}/activate`, 'POST', { expectedRevision });
          apps = apps.map(current => current.slug === updated.slug ? updated : current);
          renderApps();
          notify(`Revision ${updated.revision} is live.`);
          return () => showRevisionHistory(updated);
        }));
        makeLive.setAttribute('aria-label', `Make revision ${item.revision} live`);
        row.append(makeLive);
      }
      list.append(row);
    }
    openDialog(title, revisions.length ? [list] : [element('p', 'No saved revisions.')]);
  });
}

function showGitHubActions(app) {
  const path = `/apps/${encodeURIComponent(app.slug)}/deploy-token`;
  const title = `GitHub Actions for ${app.name}`;
  loadAppDialog(title, path, (settings) => renderGitHubActions(app, title, path, settings));
}

function renderGitHubActions(app, title, path, { createdAt, deployUrl, token }) {
  const url = element('code', deployUrl);
  const urlRow = element('div', undefined, 'copy-row');
  const copyUrl = action('Copy URL', () => void copy(url, 'deployment URL'));
  urlRow.append(url, copyUrl);
  const endpoint = element('div');
  endpoint.append(element('strong', 'Deployment URL'), urlRow);
  const content = [element('p', 'Save the deployment URL as WEBCAT_DEPLOY_URL in your GitHub Actions secrets.'), endpoint];
  const controls = element('div', undefined, 'manage-options');
  const create = action(createdAt ? 'Rotate token' : 'Create token', () => void runDialogTask(async () => {
    const issued = await request(path, 'POST');
    return () => renderGitHubActions(app, title, path, issued);
  }), createdAt ? '' : 'primary');
  controls.append(create);
  if (createdAt) {
    content.push(element('p', 'Rotating or revoking the token stops workflows that use it.'));
    controls.append(action('Revoke token', () => {
      confirmDialog(`Revoke the deployment token for ${app.name}?`, 'GitHub Actions will lose access to deploy this app.', 'Revoke token', async () => {
        await request(path, 'DELETE');
        notify('Deployment token revoked.');
        return () => showGitHubActions(app);
      }, true);
    }, 'danger'));
  }
  if (token) {
    const secret = element('div', undefined, 'secret');
    showSecret(secret, 'Deployment token', 'Save this token as WEBCAT_DEPLOY_TOKEN. WebCat shows it only once.', token);
    content.push(secret);
  }
  controls.append(externalLink('Setup guide', 'https://github.com/mhmdacyl/WebCat#deploy-from-github-actions'));
  openDialog(title, [...content, controls]);
}

function removeApp(app) {
  confirmDialog(`Remove ${app.name}?`, 'This removes the deployment and its saved revisions.', 'Remove app', async () => {
    await request(`/apps/${encodeURIComponent(app.slug)}`, 'DELETE');
    notify(`Removed ${app.name}.`);
    void loadApps();
  }, true);
}

async function loadUsers() {
  const actor = user;
  const status = byId('user-status');
  feedback(status, 'Loading users…');
  try {
    const { users } = await request('/users');
    if (user !== actor) return;
    const rows = users.map((member) => {
      const row = element('li');
      const label = element('div', undefined, 'row-label');
      label.append(element('strong', member.username), element('small', member.role === 'owner' ? 'Owner' : 'Member'));
      row.append(label);
      if (member.role !== 'owner') row.append(action('Remove user', () => removeUser(member), 'danger'));
      return row;
    });
    byId('user-list').replaceChildren(...rows);
    feedback(status);
  } catch (error) {
    if (user === actor) displayError(status, error);
  }
}

function clearActivity() {
  clearTimeout(activitySearchTimer);
  activityRequest?.abort();
  activityRequest = undefined;
  const list = byId('activity-list');
  list.replaceChildren();
  list.removeAttribute('aria-busy');
  list.hidden = true;
  feedback(byId('activity-status'));
}

function activityEntry(event) {
  const row = element('li', undefined, 'activity-entry');
  const heading = element('header', undefined, 'activity-entry-header');
  const timestamp = new Date(event.timestamp ?? NaN);
  if (Number.isFinite(timestamp.valueOf())) {
    const time = element('time', activityTimeFormat.format(timestamp));
    time.dateTime = timestamp.toISOString();
    time.title = time.dateTime;
    heading.append(time);
  }
  const level = Object.hasOwn(activityLevels, event.level) ? event.level : 'info';
  const badge = element('span', activityLevels[level], 'activity-level');
  badge.dataset.level = level;
  const source = Object.hasOwn(activitySources, event.source) ? activitySources[event.source] : 'WebCat';
  heading.append(badge, element('span', source, 'activity-source'));

  const details = element('div', undefined, 'activity-details');
  const facts = element('dl', undefined, 'activity-facts');
  const connection = event.source === 'mcp' && event.connectionName ? `${event.connectionName} - MCP` : null;
  const actor = connection || event.actor || (event.source === 'apps' ? 'Anonymous visitor' : event.source === 'server' ? 'System' : 'Anonymous request');
  const duration = Number.isFinite(event.durationMs) ? `${numberFormat.format(event.durationMs)} ms` : undefined;
  for (const [label, value] of [
    ['App', event.app], ['Actor', actor], ['Account', connection ? event.actor : null],
    ['IP', event.ip], ['Status', event.status], ['Duration', duration],
  ]) {
    if (value == null || value === '') continue;
    const item = element('div');
    item.append(element('dt', label), element('dd', value));
    facts.append(item);
  }
  details.append(element('strong', event.event, 'activity-event-name'), facts);
  row.append(heading, details);
  return row;
}

async function loadActivity() {
  clearTimeout(activitySearchTimer);
  if (user?.role !== 'owner' || activeView !== 'activity') return;
  activityRequest?.abort();
  const controller = new AbortController();
  activityRequest = controller;
  const filters = values(byId('activity-filters'));
  const query = new URLSearchParams({ limit: filters.limit });
  const filtered = ['level', 'source', 'search'].filter(name => filters[name].trim());
  for (const name of filtered) query.set(name, filters[name].trim());

  const status = byId('activity-status');
  const list = byId('activity-list');
  list.hidden = true;
  list.replaceChildren();
  list.setAttribute('aria-busy', 'true');
  feedback(status, 'Loading activity…');
  try {
    const { events } = await request(`/activity?${query}`, 'GET', undefined, controller.signal);
    if (activityRequest !== controller) return;
    if (!events.length) {
      feedback(status, filtered.length ? 'No events match these filters.' : 'No activity recorded yet.');
      return;
    }
    list.replaceChildren(...events.map(activityEntry));
    list.hidden = false;
    feedback(status, `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}.`);
  } catch (error) {
    if (activityRequest === controller) displayError(status, error);
  } finally {
    if (activityRequest === controller) {
      activityRequest = undefined;
      list.removeAttribute('aria-busy');
    }
  }
}

function addUser() {
  const username = input('text', { required: true, autoComplete: 'off', minLength: 3, maxLength: 32, autoCapitalize: 'off', spellcheck: false });
  const password = input('password', { required: true, autocomplete: 'new-password', minLength: 12, maxLength: 128 });
  openDialog('Add user', [field('Username', username), passwordField(field('Initial password', password))], 'Add user', async () => {
    await request('/users', 'POST', { username: username.value, password: password.value });
    notify(`Added ${username.value.trim()}.`);
    void loadUsers();
  });
}

function removeUser(member) {
  confirmDialog(`Remove ${member.username}?`, 'This revokes their WebCat sign-in and MCP credentials.', 'Remove user', async () => {
    await request(`/users/${member.id}`, 'DELETE');
    notify(`Removed ${member.username}.`);
    void loadUsers();
  }, true);
}

async function uploadBackup(file, proof) {
  const body = new FormData();
  for (const [name, value] of Object.entries(proof)) body.append(name, value);
  body.append('file', file);
  const result = await request('/backup/restore', 'POST', body);
  if (!result?.restored) throw new Error('WebCat did not confirm the restore. Check your backup and try again.');
}

async function waitForRestoredSession() {
  const retry = byId('retry-session');
  retry.hidden = true;
  feedback(byId('gate-status'), 'Waiting for WebCat to reconnect…');
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      const session = await request('/session', 'GET', undefined, AbortSignal.timeout(3000));
      if (session.setupRequired === false && !session.user) {
        showGate(false, 'Backup restored. Sign in with an account from the backup and reconnect your MCP clients.');
        return;
      }
    } catch {
      // The listener can be briefly unreachable while WebCat loads the backup.
    }
  }
  feedback(byId('gate-status'), 'WebCat hasn’t confirmed the restore. Check again or reload the dashboard to see its current state.');
  retry.hidden = false;
}

function beginRestore() {
  showGate(false, '', 'restarting');
  void waitForRestoredSession();
}

function restoreExisting() {
  const file = input('file', { required: true, accept: '.zip,application/zip' });
  const confirm = input('text', { required: true, pattern: 'RESTORE', maxLength: 7, autoCapitalize: 'characters', spellcheck: false });
  const warning = element('p', 'This replaces the current accounts, apps, and revisions. You’ll sign in with an account from the backup and set up your MCP connections again.', 'warning-note');
  openDialog('Restore from Backup', [warning, field('WebCat backup ZIP', file), field('Type RESTORE to confirm', confirm)], 'Restore backup', async () => {
    feedback(byId('dialog-status'), 'Uploading and checking the backup…');
    await uploadBackup(file.files[0], { confirm: confirm.value });
    return beginRestore;
  }, true);
}

function hideSecret(node) {
  node.hidden = true;
  node.replaceChildren();
}

function clearSecrets() {
  hideSecret(byId('token-artifact'));
  hideSecret(byId('oauth-artifact'));
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // LAN HTTP may lack the Clipboard API. Select a temporary field for the browser's copy command.
  }
  const active = document.activeElement;
  const buffer = Object.assign(element('textarea', undefined, 'clipboard-buffer'), { value: text, readOnly: true, tabIndex: -1 });
  (dialog.open ? dialog : document.body).append(buffer);
  try {
    buffer.focus({ preventScroll: true });
    buffer.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    buffer.remove();
    active?.focus({ preventScroll: true });
  }
}

async function copyAppLink(url) {
  if (!url) return;
  if (await writeClipboard(url)) {
    notify('App link copied.');
    return;
  }
  const link = input('text', { value: url, readOnly: true });
  openDialog('Copy app link', [field('Select and copy this link', link)]);
  link.select();
}

async function copy(node, label) {
  if (await writeClipboard(node.textContent)) {
    notify(`Copied ${label}.`);
    return;
  }
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
  notify(`Selected ${label}. Copy the text to your clipboard.`);
}

function showSecret(node, title, note, value) {
  const copyRow = element('div', undefined, 'copy-row');
  const code = element('code', value);
  copyRow.append(code, action('Copy', () => void copy(code, title.toLowerCase())));
  node.replaceChildren(element('strong', title), element('p', note), copyRow);
  node.hidden = false;
}

function tokenPermissionLabel(permission) {
  return permission === 'admin' ? 'Admin' : 'Publish only';
}

function renderTokens(tokens) {
  const rows = tokens.map((token) => {
    const row = element('li');
    const label = element('div', undefined, 'row-label');
    const details = [tokenPermissionLabel(token.permission), calendarDate(token.createdAt)].filter(Boolean).join(' · ');
    label.append(element('strong', token.name), element('small', details));
    row.append(label, action('Revoke', () => {
      confirmDialog(`Revoke ${token.name}?`, 'The client using this token will lose access to WebCat.', 'Revoke token', async () => {
        await request(`/connections/tokens/${token.id}`, 'DELETE');
        clearSecrets();
        notify('Revoked the token.');
        await loadConnections();
      }, true);
    }, 'danger'));
    return row;
  });
  byId('token-list').replaceChildren(...rows);
  byId('token-empty').hidden = tokens.length !== 0;
}

function renderMcpEndpoints(config) {
  const endpoints = [
    ['Remote MCP URL', config.mcpRemoteUrl, true],
    ['LAN MCP URL', config.mcpLanUrl],
    ['Local MCP URL', config.mcpLocalUrl],
  ];
  const rows = [];
  for (const [name, address, showWhenMissing] of endpoints) {
    const url = publicUrl(address);
    if (!url && !showWhenMissing) continue;
    const row = element('div', undefined, 'mcp-endpoint');
    row.append(element('h3', name));
    if (url) {
      const code = element('code', url);
      const button = action('Copy URL', () => void copy(code, name));
      button.setAttribute('aria-label', `Copy ${name}`);
      const controls = element('div', undefined, 'copy-row');
      controls.append(code, button);
      row.append(controls);
    } else {
      row.append(element('p', 'Not configured', 'muted'));
    }
    rows.push(row);
  }
  byId('mcp-endpoints').replaceChildren(...rows);
}

async function loadConnections() {
  const actor = user;
  const status = byId('connection-status');
  feedback(status, 'Loading connections…');
  try {
    const [config, { tokens }] = await Promise.all([request('/config'), request('/connections/tokens')]);
    if (user !== actor) return;
    renderMcpEndpoints(config);
    const pairingConfigured = config.remoteOAuthConfigured ?? config.oauthConfigured;
    byId('oauth-client-id').textContent = config.oauthClientId;
    byId('oauth-client-row').hidden = !pairingConfigured;
    byId('oauth-action').hidden = !pairingConfigured;
    byId('oauth-help').textContent = pairingConfigured
      ? 'Use the remote MCP URL to connect ChatGPT with OAuth, then enter a pairing code on the WebCat authorization screen.'
      : 'A public HTTPS MCP URL with OAuth is required to connect ChatGPT.';
    renderTokens(tokens);
    byId('connection-content').hidden = false;
    feedback(status);
  } catch (error) {
    if (user === actor) displayError(status, error);
  }
}

navigation.forEach((button) => button.addEventListener('click', () => navigate(button.dataset.view)));
filters.forEach((button) => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  renderApps();
}));
byId('app-search').addEventListener('input', renderApps);
inspectorLayout.addEventListener('change', syncAppSelection);
byId('deploy').addEventListener('click', () => selectPackage());
byId('empty-deploy').addEventListener('click', () => selectPackage());
byId('add-user').addEventListener('click', addUser);
byId('activity-filters').addEventListener('submit', (event) => {
  event.preventDefault();
  void loadActivity();
});
byId('activity-filters').addEventListener('change', (event) => {
  if (event.target.matches('select')) void loadActivity();
});
byId('activity-filters').elements.search.addEventListener('input', () => {
  clearTimeout(activitySearchTimer);
  activitySearchTimer = setTimeout(loadActivity, 250);
});
byId('start-setup').addEventListener('click', () => showGateStep('setup'));
byId('start-restore').addEventListener('click', () => showGateStep('restore'));
byId('back-welcome').addEventListener('click', () => showGateStep('welcome'));
byId('retry-session').addEventListener('click', () => {
  if (gateStep === 'restarting') void waitForRestoredSession();
  else void loadSession();
});
byId('restore-existing').addEventListener('click', restoreExisting);
byId('copy-client').addEventListener('click', () => void copy(byId('oauth-client-id'), 'client ID'));
for (const id of ['dialog-close', 'dialog-cancel']) byId(id).addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', (event) => { if (dialogBusy) event.preventDefault(); });
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  for (const wrapper of dialog.querySelectorAll('.password-field')) {
    wrapper.querySelector('input').value = '';
    setPasswordVisibility(wrapper, false);
  }
  byId('dialog-fields').replaceChildren();
  dialogTask = undefined;
});
for (const password of document.querySelectorAll('input[type=password]')) passwordField(password.closest('label'));
document.addEventListener('reset', (event) => maskPasswordFields(event.target));

async function runDialogTask(task) {
  if (dialogBusy || !task) return;
  setDialogBusy(true);
  feedback(byId('dialog-status'), 'Working…');
  try {
    const next = await task();
    setDialogBusy(false);
    if (!dialog.open) return;
    if (next) next();
    else dialog.close();
  } catch (error) {
    displayError(byId('dialog-status'), error);
  } finally {
    setDialogBusy(false);
  }
}

byId('dialog-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void runDialogTask(dialogTask);
});

byId('signin').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const credentials = values(form);
  const fields = byId('signin-fields');
  const setup = gateStep === 'setup';
  const back = byId('back-welcome');
  fields.disabled = true;
  back.disabled = true;
  feedback(byId('gate-status'), setup ? 'Creating your account…' : 'Signing in…');
  try {
    await request(setup ? '/setup' : '/login', 'POST', credentials);
    form.reset();
    await loadSession();
  } catch (error) {
    displayError(byId('gate-status'), error);
  } finally {
    fields.disabled = false;
    back.disabled = false;
  }
});

byId('first-restore').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = byId('first-restore-fields');
  const back = byId('back-welcome');
  fields.disabled = true;
  back.disabled = true;
  feedback(byId('gate-status'), 'Uploading and checking the backup…');
  try {
    await uploadBackup(form.elements.file.files[0], { setupKey: form.elements.setupKey.value });
    beginRestore();
  } catch (error) {
    displayError(byId('gate-status'), error);
  } finally {
    fields.disabled = false;
    back.disabled = false;
  }
});

byId('sign-out').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request('/logout', 'POST');
    showGate(false, 'Signed out.');
  } catch (error) {
    if (error.status === 401) showGate(false);
    else notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});

byId('password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = byId('password-status');
  const { currentPassword, newPassword, confirmPassword } = values(form);
  if (newPassword !== confirmPassword) {
    feedback(status, 'The new passwords must match.', 'error');
    return;
  }
  byId('password-fields').disabled = true;
  feedback(status, 'Saving your new password…');
  try {
    await request('/password', 'POST', { currentPassword, newPassword });
    form.reset();
    const session = await request('/session');
    if (session.user) feedback(status, 'Password changed.', 'success');
    else showGate(false, 'Password changed. Sign in with your new password.');
  } catch (error) {
    displayError(status, error);
  } finally {
    byId('password-fields').disabled = false;
  }
});

byId('token-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  const actor = user;
  const { name, permission } = values(form);
  const tokenArtifact = byId('token-artifact');
  hideSecret(tokenArtifact);
  button.disabled = true;
  try {
    const token = await request('/connections/tokens', 'POST', { name, permission: actor?.role === 'owner' ? permission : 'publish' });
    if (user === actor && activeView === 'connections') {
      form.reset();
      showSecret(tokenArtifact, 'WebCat Token', `${tokenPermissionLabel(token.permission)} access. Copy it now. WebCat only shows it once.`, token.token);
      await loadConnections();
    }
  } catch (error) {
    if (user === actor) displayError(byId('connection-status'), error);
  } finally {
    button.disabled = false;
  }
});

byId('pair-chatgpt').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const actor = user;
  button.disabled = true;
  try {
    const { code, expiresAt } = await request('/connections/oauth-code', 'POST');
    if (user !== actor || activeView !== 'connections') return;
    const expiry = new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    showSecret(byId('oauth-artifact'), 'Pairing code', `Use this code once, before ${expiry}.`, code);
  } catch (error) {
    if (user === actor) displayError(byId('connection-status'), error);
  } finally {
    button.disabled = false;
  }
});

void loadSession();
