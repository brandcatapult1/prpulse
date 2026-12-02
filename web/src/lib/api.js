import { buildContactListSearchParams, buildPopulationListSearchParams } from './contactListParams.js';

/** Sent after a successful save, so figures such as the pending-work bar can refresh at once. */
export const DATA_CHANGED_EVENT = 'prpulse:data-changed';

function announceChange(method) {
  if (method && method.toUpperCase() !== 'GET') window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
}

export async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...options.headers },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error ?? res.statusText);
    err.status = res.status;
    err.data = body;
    throw err;
  }
  announceChange(options.method);
  if (res.status === 204) return null;
  return res.json();
}

const PG_ERROR_HUMANIZERS = [
  {
    test: (msg) => /primary_collaboration_reason_check|primary_collaboration_reason is not null/i.test(msg),
    message: 'Add a collaboration reason before completing — set it on the campaign board.',
  },
];

function humanizeServerErrorMessage(msg) {
  const text = String(msg ?? '').trim();
  for (const { test, message } of PG_ERROR_HUMANIZERS) {
    if (test(text)) return message;
  }
  return text;
}

/**
 * User-facing text from a failed api() call.
 * HTTP rejections (err.status set, body.error → err.message) are returned verbatim
 * unless a known Postgres constraint should be shown in plain language.
 * Network / unreachable server → networkFallback (distinct from validation rejections).
 */
export function apiErrorMessage(
  err,
  networkFallback = 'Could not reach the server — check your connection and try again',
) {
  const msg = String(err?.message ?? '').trim();
  if (err?.status != null && msg) {
    return humanizeServerErrorMessage(msg);
  }
  if (msg && msg !== 'Failed to fetch') {
    return humanizeServerErrorMessage(msg);
  }
  return networkFallback;
}

async function download(path) {
  const res = await fetch(`/api${path}`, {
    credentials: 'include',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error ?? res.statusText);
    err.status = res.status;
    err.data = body;
    throw err;
  }
  return {
    blob: await res.blob(),
    contentDisposition: res.headers.get('content-disposition') ?? '',
  };
}

export const authApi = {
  me: () => api('/auth/me'),
  status: () => api('/auth/status'),
  logout: () => api('/auth/logout', { method: 'POST' }),
  devUsers: () => api('/auth/dev-users'),
  devSwitch: (userId) => api('/auth/dev-switch', { method: 'POST', body: JSON.stringify({ user_id: userId }) }),
};

export const dashboardApi = {
  get: () => api('/dashboard'),
  workspace: (scopeUserId) => {
    const q = scopeUserId ? `?scope_user_id=${encodeURIComponent(scopeUserId)}` : '';
    return api(`/dashboard/workspace${q}`);
  },
  directReports: () => api('/dashboard/direct-reports'),
};

export const contactsApi = {
  list: ({
    page = 1,
    pageSize = 50,
    query = '',
    filters = {},
    includeArchived = false,
  } = {}) => {
    const params = buildContactListSearchParams({
      page,
      pageSize,
      query,
      filters,
      includeArchived,
    });
    return api(`/contacts?${params.toString()}`);
  },
  get: (id) => api(`/contacts/${id}`),
  engagements: (id) => api(`/contacts/${id}/engagements`),
  creatorStats: (id) => api(`/contacts/${id}/creator-stats`),
  recordInstagramRequest: (id, channel) =>
    api(`/contacts/${id}/instagram-request`, { method: 'POST', body: JSON.stringify({ channel }) }),
  disconnectInstagram: (id) => api(`/contacts/${id}/instagram-connection`, { method: 'DELETE' }),
  instagramLinks: (contactIds) =>
    api('/contacts/batch/instagram-links', { method: 'POST', body: JSON.stringify({ contact_ids: contactIds }) }),
  syncCreatorStats: (id) => api(`/contacts/${id}/creator-stats/sync`, { method: 'POST' }),
  update: (id, body) => api(`/contacts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  create: (body) => api('/contacts/quick-add', { method: 'POST', body: JSON.stringify(body) }),
  quickAdd: (body) => api('/contacts/quick-add', { method: 'POST', body: JSON.stringify(body) }),
  batchSetStatus: (contactIds, status) =>
    api('/contacts/batch/set-status', {
      method: 'POST',
      body: JSON.stringify({ contact_ids: contactIds, status }),
    }),
  batchAddTag: (contactIds, tagId) =>
    api('/contacts/batch/add-tag', {
      method: 'POST',
      body: JSON.stringify({ contact_ids: contactIds, tag_id: tagId }),
    }),
  batchSetPrimaryCategory: (contactIds, primaryCategoryId) =>
    api('/contacts/batch/set-primary-category', {
      method: 'POST',
      body: JSON.stringify({ contact_ids: contactIds, primary_category_id: primaryCategoryId }),
    }),
  lookupMobile: (mobile, countryCode) => {
    const q = countryCode ? `?country=${encodeURIComponent(countryCode)}` : '';
    return api(`/contacts/lookup/mobile/${encodeURIComponent(mobile)}${q}`);
  },
  populationForCampaign: (campaignId, {
    page = 1,
    pageSize = 50,
    query = '',
    filters = {},
  } = {}) => {
    const params = buildPopulationListSearchParams({ page, pageSize, query, filters });
    return api(`/contacts/population/campaign/${campaignId}?${params.toString()}`);
  },
  blacklist: (id, reason) =>
    api(`/contacts/${id}/blacklist`, { method: 'POST', body: JSON.stringify({ reason }) }),
  clearBlacklist: (id) => api(`/contacts/${id}/blacklist`, { method: 'DELETE' }),
};

/** Fetch all contacts by paging through the list API (for dedup / reference lookups). */
export async function fetchAllContacts(options = {}) {
  const pageSize = 200;
  let page = 1;
  const all = [];

  while (true) {
    const data = await contactsApi.list({ ...options, page, pageSize });
    const rows = data?.rows ?? [];
    const total = data?.total ?? rows.length;
    all.push(...rows);
    if (all.length >= total || rows.length === 0) break;
    page += 1;
  }

  return all;
}

export const campaignsApi = {
  list: (opts = {}) => api(opts.includeArchived ? '/campaigns?include_archived=1' : '/campaigns'),
  assignableManagers: () => api('/campaigns/assignable-managers'),
  create: (body) => api('/campaigns', { method: 'POST', body: JSON.stringify(body) }),
  get: (id) => api(`/campaigns/${id}`),
  update: (id, body) => api(`/campaigns/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  exportNotContacted: (id) => download(`/campaigns/${id}/export-not-contacted`),
  populate: (id, body) =>
    api(`/campaigns/${id}/populate`, { method: 'POST', body: JSON.stringify(body) }),
};

export const engagementsApi = {
  byCampaign: (campaignId) => api(`/engagements/campaign/${campaignId}`),
  deliverablesByCampaign: (campaignId) => api(`/engagements/campaign/${campaignId}/deliverables`),
  feedbackByCampaign: (campaignId) => api(`/engagements/campaign/${campaignId}/feedback`),
  assignedToMe: () => api('/engagements/assigned/me'),
  get: (id) => api(`/engagements/${id}`),
  update: (id, body) => api(`/engagements/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  reopen: (id) => api(`/engagements/${id}/reopen`, { method: 'POST', body: JSON.stringify({}) }),
  deliverables: (id) => api(`/engagements/${id}/deliverables`),
  createDeliverable: (id, body) =>
    api(`/engagements/${id}/deliverables`, { method: 'POST', body: JSON.stringify(body) }),
  updateDeliverable: (engagementId, deliverableId, body) =>
    api(`/engagements/${engagementId}/deliverables/${deliverableId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteDeliverable: (engagementId, deliverableId) =>
    api(`/engagements/${engagementId}/deliverables/${deliverableId}`, { method: 'DELETE' }),
  feedback: (id) => api(`/engagements/${id}/feedback`),
  saveFeedback: (id, body) =>
    api(`/engagements/${id}/feedback`, { method: 'PUT', body: JSON.stringify(body) }),
  timeline: (id) => api(`/engagements/${id}/timeline`),
  visitReminder: (id, body) =>
    api(`/engagements/${id}/visit-reminder`, { method: 'POST', body: JSON.stringify(body) }),
  schedule: (id, body) =>
    api(`/engagements/${id}/schedule`, { method: 'POST', body: JSON.stringify(body) }),
};

export const registrationsApi = {
  list: () => api('/registrations'),
  branding: () => api('/registrations/branding'),
  cities: (country) =>
    api(`/registrations/cities${country ? `?country=${encodeURIComponent(country)}` : ''}`),
  countries: () => api('/registrations/countries'),
  categories: () => api('/registrations/categories'),
  submit: (body) => api('/registrations', { method: 'POST', body: JSON.stringify(body) }),
  instagramPreview: (id) => api(`/registrations/${id}/instagram-preview`),
  update: (id, body) => api(`/registrations/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
};

export const notificationsApi = {
  unseen: ({ background = false } = {}) => api(background ? '/notifications?background=1' : '/notifications'),
  pending: () => api('/notifications/pending'),
};

export const brandsApi = {
  list: () => api('/brands'),
  create: (body) => api('/brands', { method: 'POST', body: JSON.stringify(body) }),
  get: (id) => api(`/brands/${id}`),
  accountManagers: () => api('/brands/account-managers/list'),
  update: (id, body) => api(`/brands/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
};

export const importApi = {
  contacts: (rows) => api('/import/contacts', { method: 'POST', body: JSON.stringify(rows) }),
  campaigns: (rows) => api('/import/campaigns', { method: 'POST', body: JSON.stringify(rows) }),
};

export const adminApi = {
  users: () => api('/admin/users'),
  createUser: (body) => api('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  updateUser: (id, body) => api(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  auditLog: (entityType) => {
    const q = entityType ? `?entity_type=${encodeURIComponent(entityType)}` : '';
    return api(`/admin/audit-log${q}`);
  },
  orgBranding: () => api('/admin/org-branding'),
  updateOrgBranding: (body) =>
    api('/admin/org-branding', { method: 'PATCH', body: JSON.stringify(body) }),
  createCountry: (body) => api('/admin/countries', { method: 'POST', body: JSON.stringify(body) }),
  updateCountry: (code, body) => api(`/admin/countries/${encodeURIComponent(code)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteCountry: (code, force = false) => api(`/admin/countries/${encodeURIComponent(code)}${force ? '?force=true' : ''}`, { method: 'DELETE' }),
  createCity: (body) => api('/admin/cities', { method: 'POST', body: JSON.stringify(body) }),
  deleteCity: (id) => api(`/admin/cities/${id}`, { method: 'DELETE' }),
  seedDemo: (reset = false) =>
    api('/admin/seed-demo', { method: 'POST', body: JSON.stringify({ reset }) }),
};

export const orgBrandingApi = {
  get: () => api('/org/branding'),
  update: (body) => api('/admin/org-branding', { method: 'PATCH', body: JSON.stringify(body) }),
};

export const reportsApi = {
  brands: () => api('/reports/brands'),
  brandCampaigns: (brandId) => api(`/reports/brands/${brandId}/campaigns`),
  campaignCycles: (campaignId) => api(`/reports/campaigns/${campaignId}/cycles`),
  cycleReport: (cycleId) => api(`/reports/cycles/${cycleId}`),
  refreshMetrics: (cycleId) => api(`/reports/cycles/${cycleId}/refresh-metrics`, { method: 'POST' }),
  cyclePdf: (cycleId) => download(`/reports/cycles/${cycleId}/pdf`),
};

export const prProgressApi = {
  campaigns: () => api('/pr-progress/campaigns'),
  managers: (campaign) => api(`/pr-progress/managers${campaign ? `?campaign=${encodeURIComponent(campaign)}` : ''}`),
  creators: (campaignId, manager, creator, before, prev, until) => {
    const q = new URLSearchParams();
    if (before) q.set('before', before);
    if (until) q.set('until', until);
    if (prev) q.set('prev', prev);
    if (manager) q.set('manager', manager);
    if (creator) q.set('creator', creator);
    return api(`/pr-progress/campaigns/${campaignId}/creators${q.size ? `?${q}` : ''}`);
  },
  team: (cycle) => api(`/pr-progress/team?cycle=${encodeURIComponent(cycle)}`),
  teamPdf: (cycle, sort, dir) =>
    download(`/pr-progress/team/pdf?cycle=${encodeURIComponent(cycle)}&sort=${encodeURIComponent(sort)}&dir=${dir}`),
  teamXlsx: (cycle, sort, dir) =>
    download(`/pr-progress/team/xlsx?cycle=${encodeURIComponent(cycle)}&sort=${encodeURIComponent(sort)}&dir=${dir}`),
  xlsx: (cycle, sort, dir, campaign, manager, creator) =>
    download(`/pr-progress/xlsx?cycle=${encodeURIComponent(cycle)}&sort=${encodeURIComponent(sort)}&dir=${dir}${campaign ? `&campaign=${encodeURIComponent(campaign)}` : ''}${manager ? `&manager=${encodeURIComponent(manager)}` : ''}${creator ? `&creator=${encodeURIComponent(creator)}` : ''}`),
  cycles: (campaign) => api(`/pr-progress/cycles${campaign ? `?campaign=${encodeURIComponent(campaign)}` : ''}`),
  report: (cycle, campaign, manager, creator) =>
    api(`/pr-progress?cycle=${encodeURIComponent(cycle)}${campaign ? `&campaign=${encodeURIComponent(campaign)}` : ''}${manager ? `&manager=${encodeURIComponent(manager)}` : ''}${creator ? `&creator=${encodeURIComponent(creator)}` : ''}`),
  pdf: (cycle, sort, dir, campaign, manager, creator, expanded = []) =>
    download(`/pr-progress/pdf?cycle=${encodeURIComponent(cycle)}&sort=${encodeURIComponent(sort)}&dir=${dir}${campaign ? `&campaign=${encodeURIComponent(campaign)}` : ''}${manager ? `&manager=${encodeURIComponent(manager)}` : ''}${creator ? `&creator=${encodeURIComponent(creator)}` : ''}${expanded.length ? `&expanded=${expanded.join(',')}` : ''}`),
};

export const lookupApi = {
  tags: () => api('/lookup/tags'),
  categories: () => api('/lookup/categories'),
  countries: () => api('/lookup/countries'),
  cities: (country) =>
    api(`/lookup/cities${country ? `?country=${encodeURIComponent(country)}` : ''}`),
};

/** Admin / Senior Manager tags master list (`/api/tags`). */
export const tagsApi = {
  list: (includeArchived = false) =>
    api(`/tags${includeArchived ? '?includeArchived=true' : ''}`),
  create: (body) => api('/tags', { method: 'POST', body: JSON.stringify(body) }),
  update: (id, body) => api(`/tags/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
};
